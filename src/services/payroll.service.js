import mongoose from "mongoose";
import Payroll from "../models/employeePayroll.model.js";
import Employee from "../models/employee.model.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeeId, expectedVersion, onlyKeys } from "./employeeContract.service.js";
import { employeeRecord } from "./employee.service.js";
import { calculateEmployeePayroll, frozenPayrollCalculation, saveCalculatedDraft, validPayrollPeriod } from "./payrollCalculation.service.js";
import { payrollAmounts, salarySettlement, exactPaiseSum } from "../../shared/payrollMoney.mjs";
import { PAYROLL_ENGINE_VERSION } from "../../shared/payrollCalculation.mjs";
import { decimalInteger, employeeFinancialState } from "./employeeBalances.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { assertPayrollEngineConstraints, assertAdvanceConstraints, assertAdjustmentConstraints } from "./hrConstraints.service.js";
import { resolveRequestPermissions } from "./permissionResolver.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { effectiveSettings } from "./advance.service.js";
import ApiError from "../utils/ApiError.js";

const fail = (code, message) => { throw new ApiError(code, message); };
const snapshot = callback => mongoose.connection.transaction(callback, { readConcern: { level: "snapshot" }, readPreference: "primary" });
export async function payrollRecord(scope, id, session) {
  const row = await Payroll.findOne(hrFilter(scope, { _id: employeeId(id) })).select("+calculationInputs").session(session).maxTimeMS(5000);
  if (!row) fail(404, "Payroll not found"); return row;
}
export async function payrollReadAccess(req) { return (await resolveRequestPermissions(req)).effectivePermissions[P.employeePayments.view] === true; }
export async function resolvePayrollCalculation(row, scope, session, timezone) {
  if (row.status === "draft" && row.calculationVersion === PAYROLL_ENGINE_VERSION) {
    const calculation = await calculateEmployeePayroll(scope, row.employeeId, row.payrollPeriod, session, { excludePayrollId: row._id, timezone });
    return { ...calculation.result, currentEmployee: calculation.inputs.employee, currentSources: true };
  }
  return { ...frozenPayrollCalculation(row), currentSources: false };
}
export async function payrollPresentation(row, scope, session, { timezone, payments = false, detail = false } = {}) {
  const calculation = await resolvePayrollCalculation(row, scope, session, timezone), totals = calculation.sourceReady === false ? null : calculation.totals;
  const settlement = payments ? await employeeFinancialState(row, scope, { session }) : null;
  const lifecycle = row.status === "voided" ? "cancelled" : row.status === "draft" ? row.reviewState === "pending_approval" && !row.calculationInvalidation ? "pending_approval" : "draft" : settlement?.paymentStatus === "paid" ? "paid" : settlement?.paidAmountPaise > 0 ? "partially_paid" : "approved";
  return { id: row.id, employeeId: String(row.employeeId), employee: { employeeCode: calculation.currentEmployee?.employeeCode || row.employeeSnapshot.employeeCode, fullName: calculation.currentEmployee?.fullName || row.employeeSnapshot.fullName }, period: row.payrollPeriod, status: row.status, version: row.version, engineVersion: row.calculationVersion, calculationState: calculation.state, blockers: calculation.blockers || [], currentSources: calculation.currentSources, dueDate: row.status === "draft" ? calculation.salary?.dueDate || null : row.dueDate, totals,
    lifecycle, createdBy: String(row.createdBy), submittedBy: row.submittedBy ? String(row.submittedBy) : null, submittedAt: row.submittedAt, approvedAt: row.approvedAt,
    figures: payrollRegisterFigures(row, calculation),
    disbursementAmountPaise: row.status === "voided" ? 0 : calculation.disbursementAmountPaise ?? (calculation.ready ? Math.max(0, totals?.netPayablePaise || 0) : 0), deductionDeficitPaise: calculation.deductionDeficitPaise ?? 0,
    ...(payments && { settlement }),
    ...(detail && { breakdown: calculation.breakdown, salary: calculation.salary || null, adjustments: calculation.adjustments || row.adjustments, recoveries: calculation.recoveries || row.recoveries, statutoryLines: calculation.statutoryLines || row.statutoryLines || [], deferredAdvanceRecoveryPaise: calculation.deferredAdvanceRecoveryPaise, legacySnapshot: Boolean(calculation.legacySnapshot) }) };
}
export function payrollRegisterFigures(row, calculation) {
  const unknown = calculation.sourceReady === false, salary = calculation.salary, components = calculation.salaryComponents || row.salaryComponents || [], adjustments = calculation.adjustments || row.adjustments || [], recoveries = calculation.recoveries || row.recoveries || [];
  const monthly = new Map(); for (const line of salary?.segments?.flatMap(segment => segment.components) || components) if (line.type === "earning") monthly.set(line.code, line.monthlyAmountPaise);
  const days = salary?.attendanceDays, count = status => days ? days.filter(day => day.status === status && day.approvalStatus === "approved").length : row.attendanceSnapshot?.[{ present: "presentDays", absent: "absentDays", half_day: "halfDays", paid_leave: "paidLeaveDays" }[status]] ?? null;
  const signed = line => line.amountPaise * (line.reversal ? -1 : 1);
  return { monthlySalaryPaise: monthly.size ? exactPaiseSum([...monthly.values()]) : null, workingDays: salary?.segments ? salary.segments.reduce((sum, segment) => sum + segment.scheduledDays, 0) : null, present: count("present"), absent: count("absent"), halfDays: count("half_day"), paidLeave: count("paid_leave"),
    earnedSalaryPaise: unknown ? null : exactPaiseSum(components.filter(line => line.type === "earning").map(line => line.amountPaise)), attendanceDeductionsPaise: unknown || !calculation.breakdown?.length ? null : exactPaiseSum(calculation.breakdown.filter(line => line.direction === "earning" && line.absenceDeductionPaise != null).map(line => line.absenceDeductionPaise)),
    incentivesPaise: unknown ? null : exactPaiseSum(adjustments.filter(line => ["incentive", "bonus"].includes(line.kind)).map(signed)), penaltiesPaise: unknown ? null : exactPaiseSum(adjustments.filter(line => ["penalty", "deduction"].includes(line.kind)).map(signed)), advanceRecoveryPaise: unknown ? null : exactPaiseSum(recoveries.map(line => line.amountPaise)) };
}
export async function payrollPreview(req) {
  onlyKeys(req.query, ["employeeId", "period"]);
  if (!validPayrollPeriod(req.query.period)) fail(400, "Choose a valid payroll month");
  const employee = employeeId(req.query.employeeId), payments = await payrollReadAccess(req);
  return snapshot(async session => {
    const existing = await Payroll.findOne(hrFilter(req.hrActor, { employeeId: employee, payrollPeriod: req.query.period })).select("+calculationInputs").session(session);
    // A preview of a finalized payroll is its frozen approved result. Current
    // advance balances and future policy revisions never rewrite that result.
    if (existing && existing.status !== "draft") return { payroll: await payrollPresentation(existing, req.hrActor, session, { timezone: req.hrConfiguration.timezone, payments, detail: true }), finalized: true };
    const calculation = await calculateEmployeePayroll(req.hrActor, employee, req.query.period, session, { timezone: req.hrConfiguration.timezone, excludePayrollId: existing?._id });
    return { calculation: calculation.result, sourceHash: calculation.sourceHash, ...(existing && { draft: { id: existing.id, version: existing.version } }), finalized: false };
  });
}
export async function readPayroll(req) {
  onlyKeys(req.query, []); const payments = await payrollReadAccess(req);
  return snapshot(async session => ({ payroll: await payrollPresentation(await payrollRecord(req.hrActor, req.params.id, session), req.hrActor, session, { timezone: req.hrConfiguration.timezone, payments, detail: true }) }));
}
export async function payrollMeta(req) {
  onlyKeys(req.query, ["q"]);
  if (req.query.q !== undefined && (typeof req.query.q !== "string" || req.query.q.trim().length < 2 || req.query.q.length > 80)) fail(400, "Enter at least two employee search characters");
  const pattern = req.query.q?.trim().normalize("NFKC").toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const employees = pattern ? await Employee.find(hrFilter(req.hrActor, { $or: [{ employeeCode: new RegExp(`^${pattern}`) }, { searchName: new RegExp(`^${pattern}`) }] })).select("fullName employeeCode").sort({ employeeCode: 1 }).limit(25).maxTimeMS(5000).lean() : [];
  const today = companyAttendanceDate(new Date(), req.hrConfiguration.timezone), settings = await effectiveSettings(req.hrActor, today);
  return { today, timezone: req.hrConfiguration.timezone, paymentModes: (settings?.configuration.advancePaymentModes || []).map(({ code, label }) => ({ code, label })), employees: employees.map(row => ({ id: String(row._id), employeeCode: row.employeeCode, fullName: row.fullName })) };
}
export async function readPayrolls(req) {
  onlyKeys(req.query, ["employeeId", "period", "status", "page", "limit"]);
  if (Object.values(req.query).some(value => typeof value !== "string")) fail(400, "Invalid payroll filters");
  const q = req.query, page = Number(q.page || 1), limit = Number(q.limit || 25), filter = {};
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 25 || q.period && !validPayrollPeriod(q.period) || q.status && !["draft", "approved", "posted", "voided"].includes(q.status)) fail(400, "Choose valid payroll filters and pagination");
  if (q.employeeId) filter.employeeId = employeeId(q.employeeId); if (q.period) filter.payrollPeriod = q.period; if (q.status) filter.status = q.status;
  const payments = await payrollReadAccess(req);
  return snapshot(async session => {
    const scoped = hrFilter(req.hrActor, filter), total = await Payroll.countDocuments(scoped).session(session).maxTimeMS(5000), rows = await Payroll.find(scoped).select("+calculationInputs").sort({ payrollPeriod: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).session(session).maxTimeMS(5000), payrolls = [];
    for (const row of rows) payrolls.push(await payrollPresentation(row, req.hrActor, session, { timezone: req.hrConfiguration.timezone, payments }));
    return { payrolls, pagination: { total, page, limit, hasMore: page * limit < total } };
  });
}
export async function calculatePayrollCommand(req, creating = false) {
  onlyKeys(req.query, []); onlyKeys(req.body, creating ? ["employeeId", "period"] : []);
  const employee = creating ? employeeId(req.body.employeeId) : null, period = creating ? req.body.period : null;
  if (creating && !validPayrollPeriod(period)) fail(400, "Choose a valid payroll month");
  await assertPayrollEngineConstraints(); await assertAdvanceConstraints(); await assertAdjustmentConstraints();
  const id = creating ? new mongoose.Types.ObjectId() : employeeId(req.params.id), namespace = creating ? "payroll.calculate" : "payroll.recalculate", key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, expectedVersion: creating ? 0 : expectedVersion(req.get("If-Match")), payload: creating ? { employeeId: String(employee), period } : {}, requiredPermissions: [P.payroll.view, P.payroll.calculate], ...(!creating && { target: { Model: Payroll, id } }), audit: { entityType: "EmployeePayroll", entityId: id, action: namespace, changedFields: ["payroll"] },
    execute: async ({ scope, session, resource }) => {
      if (creating && await Payroll.exists(hrFilter(scope, { employeeId: employee, payrollPeriod: period })).session(session)) fail(409, "This employee already has a payroll record for that month; refresh its draft");
      if (resource && resource.status !== "draft") fail(409, "Only a draft payroll can be recalculated");
      const row = resource || new Payroll({ _id: id, employeeId: employee, payrollPeriod: period, createdBy: scope.userId });
      await saveCalculatedDraft(row, scope, session, req.hrConfiguration.timezone);
      return [{ entityType: "EmployeePayroll", entityId: row._id }];
    } });
}
export async function employeeSalaryOutstanding(scope, employee, session, { page = 1, limit = 25 } = {}) {
  const rows = await Payroll.find(hrFilter(scope, { employeeId: employee, status: { $in: ["approved", "posted"] } })).select("payrollPeriod dueDate salaryComponents.type salaryComponents.amountPaise adjustments.kind adjustments.reversal adjustments.amountPaise recoveries.amountPaise statutoryLines.amountPaise").sort({ payrollPeriod: -1 }).limit(1001).session(session).maxTimeMS(5000).lean();
  if (rows.length > 1000) fail(422, "Salary history requires a bounded archival report before aggregating more than 1000 periods");
  const cash = rows.length ? await mongoose.model("EmployeePayment").aggregate([{ $match: hrFilter(scope, { employeeId: new mongoose.Types.ObjectId(String(employee)), kind: "salary", payrollId: { $in: rows.map(row => row._id) } }) }, { $group: { _id: "$payrollId", amount: { $sum: { $multiply: [{ $toDecimal: { $toLong: "$amountPaise" } }, { $cond: [{ $ifNull: ["$reversesPaymentId", false] }, -1, 1] }] } } } }]).session(session).option({ maxTimeMS: 5000 }) : [];
  const paid = new Map(cash.map(row => [String(row._id), decimalInteger(row.amount)]));
  const all = rows.map(row => ({ payrollId: String(row._id), period: row.payrollPeriod, dueDate: row.dueDate, ...salarySettlement(payrollAmounts(row).netPayablePaise, paid.get(String(row._id)) || 0) }));
  return { totalOutstandingSalaryPaise: exactPaiseSum(all.map(row => row.outstandingBalancePaise)), totalOverpaymentPaise: exactPaiseSum(all.map(row => row.overpaymentAmountPaise)), totalPaidPaise: exactPaiseSum(all.map(row => row.paidAmountPaise)), periods: all.slice((page - 1) * limit, page * limit), pagination: { total: all.length, page, limit, hasMore: page * limit < all.length } };
}
export async function readSalaryOutstanding(req) {
  onlyKeys(req.query, ["employeeId", "page", "limit"]);
  const employee = employeeId(req.query.employeeId), page = Number(req.query.page || 1), limit = Number(req.query.limit || 25);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 25) fail(400, "Invalid salary outstanding pagination");
  return snapshot(async session => { await employeeRecord(req.hrActor, employee, { session }); return employeeSalaryOutstanding(req.hrActor, employee, session, { page, limit }); });
}
// Public internal adapters for salary-slip/report phases: consume the same
// verified presentation, never recompute component formulas in renderers.
export const payrollSlipData = (row, scope, session, options = {}) => payrollPresentation(row, scope, session, { ...options, detail: true });
export const payrollReportData = payrollPresentation;
