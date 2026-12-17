import mongoose from "mongoose";
import Advance from "../models/employeeAdvance.model.js";
import Payment from "../models/employeePayment.model.js";
import Employee from "../models/employee.model.js";
import Settings from "../models/employeePayrollSettings.model.js";
import Payroll, { payrollAmounts } from "../models/employeePayroll.model.js";
import { hrFilter } from "./hrAccess.service.js";
import { advanceFields, advanceMoney, advanceQuery } from "./advanceContract.service.js";
import { employeeId, expectedVersion, onlyKeys } from "./employeeContract.service.js";
import { employeeRecord } from "./employee.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { advanceBalancePipeline, advanceFacts } from "./advanceBalances.service.js";
import { decimalInteger, employeeFinancialHistory } from "./employeeBalances.service.js";
import { advanceStatus, planAdvanceRecoveries } from "../../shared/advanceRecovery.mjs";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import { resolveRequestPermissions } from "./permissionResolver.js";
import { assertAdvanceConstraints } from "./hrConstraints.service.js";
import ApiError from "../utils/ApiError.js";
import { isLocalDate } from "../models/employeeSchema.js";

const fail = (code, message) => { throw new ApiError(code, message); };
export const PAYMENT_PERMISSIONS = [P.advances.view, P.employeePayments.view, P.employeePayments.create, P.employeePayments.confirm];
export async function advanceRecord(scope, value, session = null) { const row = await Advance.findOne(hrFilter(scope, { _id: employeeId(value) })).session(session).maxTimeMS(5000); if (!row) fail(404, "Advance not found"); return row; }
const snapshot = callback => mongoose.connection.transaction(callback, { readConcern: { level: "snapshot" }, readPreference: "primary" });
const dto = (row, facts) => ({ id: String(row._id), employeeId: String(row.employeeId), version: row.version, contractVersion: row.contractVersion,
  requestedAmountPaise: row.requestedAmountPaise, approvedAmountPaise: row.approvedAmountPaise ?? null, requestedOn: row.requestedOn, reason: row.reason, remarks: row.remarks,
  preferredPaymentMode: row.preferredPaymentMode, preferredOtherModeCode: row.preferredOtherModeCode, recoveryType: row.recoveryType, recoveryStartPeriod: row.recoveryStartPeriod, scheduledRecoveryPaise: row.scheduledRecoveryPaise ?? null, recoveryPriority: row.recoveryPriority, recoveryConsent: row.recoveryConsent,
  approvalStatus: row.approvalStatus, createdBy: String(row.createdBy), approvedBy: row.approvedBy ? String(row.approvedBy) : null, approvedAt: row.approvedAt, approvalReference: row.approvalReference, decisionReason: row.decisionReason,
  cancelledBy: row.cancelledBy ? String(row.cancelledBy) : null, cancelledAt: row.cancelledAt, createdAt: row.createdAt,
  requestedByName: row.requestedByName, approvedByName: row.approvedByName, cancelledByName: row.cancelledByName,
  ...facts, lifecycle: advanceStatus(row, facts) });
export async function readAdvances(req) {
  const query = advanceQuery(req.query);
  return snapshot(async session => {
    const [result] = await Advance.aggregate([
      { $match: hrFilter(req.hrActor, query.filter) }, { $sort: { createdAt: -1, _id: -1 } }, ...advanceBalancePipeline(), ...(query.status ? [{ $match: { lifecycle: query.status } }] : []),
      { $facet: { rows: [{ $skip: (query.page - 1) * query.limit }, { $limit: query.limit }], metrics: [{ $group: { _id: null, count: { $sum: 1 }, disbursedAmountPaise: { $sum: "$disbursedAmountPaise" }, recoveredAmountPaise: { $sum: "$recoveredAmountPaise" }, remainingAmountPaise: { $sum: "$remainingAmountPaise" }, reservedAmountPaise: { $sum: "$reservedAmountPaise" } } }] } },
    ]).session(session).option({ maxTimeMS: 8000 });
    const employees = await Employee.find(hrFilter(req.hrActor, { _id: { $in: result.rows.map(row => row.employeeId) } })).select("employeeCode fullName").session(session).lean();
    const numeric = value => ({ disbursedAmountPaise: decimalInteger(value.disbursedAmountPaise), recoveredAmountPaise: decimalInteger(value.recoveredAmountPaise), remainingAmountPaise: decimalInteger(value.remainingAmountPaise), reservedAmountPaise: decimalInteger(value.reservedAmountPaise) });
    const metrics = { count: result.metrics[0]?.count || 0, ...numeric(result.metrics[0] || {}) };
    return { advances: result.rows.map(row => ({ ...dto(row, numeric(row)), employee: employees.filter(employee => String(employee._id) === String(row.employeeId)).map(employee => ({ id: String(employee._id), employeeCode: employee.employeeCode, fullName: employee.fullName }))[0] || null })), metrics, pagination: { page: query.page, limit: query.limit, total: metrics.count, hasMore: query.page * query.limit < metrics.count } };
  });
}
export async function advanceMeta(req) {
  onlyKeys(req.query, ["q", "date"]);
  if (req.query.date !== undefined && (!isLocalDate(req.query.date) || req.query.date > companyAttendanceDate(new Date(), req.hrConfiguration.timezone))) fail(400, "Choose a valid payment mode review date");
  if (req.query.q !== undefined && (typeof req.query.q !== "string" || req.query.q.trim().length < 2 || req.query.q.length > 80)) fail(400, "Enter at least two characters to search employees");
  const pattern = req.query.q?.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const employees = pattern ? await Employee.find(hrFilter(req.hrActor, { $or: [{ employeeCode: new RegExp(`^${pattern.toUpperCase()}`) }, { searchName: new RegExp(`^${pattern.normalize("NFKC").toUpperCase()}`) }] })).select("employeeCode fullName employmentStatus").sort({ employeeCode: 1 }).limit(25).maxTimeMS(5000).lean() : [];
  const date = companyAttendanceDate(new Date(), req.hrConfiguration.timezone), settings = await effectiveSettings(req.hrActor, req.query.date || date);
  return { employees: employees.map(row => ({ id: String(row._id), fullName: row.fullName, employeeCode: row.employeeCode, employmentStatus: row.employmentStatus })), paymentModes: [{ code: "cash", label: "Cash" }, { code: "upi", label: "UPI" }, { code: "bank_transfer", label: "Bank Transfer" }, ...(settings?.configuration.advancePaymentModes || []).map(mode => ({ code: `other:${mode.code}`, label: mode.label }))], today: date, timezone: req.hrConfiguration.timezone };
}
export async function readAdvance(req) {
  onlyKeys(req.query, []);
  return snapshot(async session => { const row = await advanceRecord(req.hrActor, req.params.id, session), facts = (await advanceFacts(req.hrActor, [row._id], { session, timezone: req.hrConfiguration.timezone })).get(row.id), employee = await employeeRecord(req.hrActor, row.employeeId, { session }); return { advance: dto(row, facts), employee: { id: employee.id, fullName: employee.fullName, employeeCode: employee.employeeCode } }; });
}
export async function readAdvanceHistory(req) {
  onlyKeys(req.query, ["before", "beforeId", "recoveryBefore", "recoveryBeforeId"]);
  for (const prefix of ["", "recovery"]) { const at = prefix ? req.query.recoveryBefore : req.query.before, id = prefix ? req.query.recoveryBeforeId : req.query.beforeId; if (Boolean(at) !== Boolean(id) || at && (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || !mongoose.isObjectIdOrHexString(id))) fail(400, "Invalid advance history cursor"); }
  const access = await resolveRequestPermissions(req), privatePayment = access.effectivePermissions[P.employeePayments.view] === true;
  return snapshot(async session => {
    const row = await advanceRecord(req.hrActor, req.params.id, session), history = await employeeFinancialHistory(row, req.hrActor, { session, limit: 25,
      paymentCursor: req.query.before ? { at: req.query.before, id: req.query.beforeId } : null, recoveryCursor: req.query.recoveryBefore ? { at: req.query.recoveryBefore, id: req.query.recoveryBeforeId } : null });
    const proofIds = privatePayment ? await Payment.find(hrFilter(req.hrActor, { _id: { $in: history.payments.map(payment => payment._id) }, "proof.storageKey": { $exists: true } })).select("_id").session(session).lean() : [];
    return { payments: history.payments.map(payment => ({ id: String(payment._id), kind: payment.kind, amountPaise: payment.amountPaise, paidAt: payment.paidAt, reversesPaymentId: payment.reversesPaymentId ? String(payment.reversesPaymentId) : null,
      ...(privatePayment && { method: payment.otherMethod?.label || payment.method, transactionReference: payment.cashMovement.reference, paidBy: String(payment.confirmedBy), paidByName: payment.paidByName, reviewReference: payment.reviewReference, remarks: payment.remarks, proofUrl: proofIds.some(proof => String(proof._id) === String(payment._id)) ? `/advances/${row.id}/payments/${payment._id}/proof` : null }) })),
      recoveries: history.recoveryPayrolls.map(payroll => ({ id: String(payroll._id), period: payroll.payrollPeriod, status: payroll.status, postedAt: payroll.postedAt, voidedAt: payroll.voidedAt, amountPaise: payroll.recoveries.find(line => String(line.advanceId) === row.id).amountPaise })), nextPayment: history.nextPaymentCursor, nextRecovery: history.nextRecoveryCursor };
  });
}
export async function writeAdvance(req, action) {
  onlyKeys(req.query, []); await assertAdvanceConstraints();
  const create = action === "create", decision = ["approve", "reject"].includes(action), namespace = `advance.${action}`, key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  const entityId = create ? new mongoose.Types.ObjectId() : employeeId(req.params.id);
  let fields;
  if (create || action === "update") fields = advanceFields(req.body, req.hrConfiguration.timezone);
  else {
    onlyKeys(req.body, action === "approve" ? ["approvedAmountPaise", "approvalReference"] : ["reason"]);
    if (action === "approve") { if (typeof req.body.approvalReference !== "string" || !req.body.approvalReference.trim() || req.body.approvalReference.length > 120) fail(400, "An approval reference is required"); fields = { approvedAmountPaise: advanceMoney(req.body.approvedAmountPaise), approvalReference: req.body.approvalReference.trim() }; }
    else { if (typeof req.body.reason !== "string" || !req.body.reason.trim() || req.body.reason.length > 500) fail(400, "A decision reason is required"); fields = { decisionReason: req.body.reason.trim() }; }
  }
  const permissions = [P.advances.view, decision || action === "cancel" ? P.advances.approve : P.advances.create];
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, expectedVersion: create ? 0 : expectedVersion(req.get("If-Match")), payload: { ...fields, ...(fields.employeeId && { employeeId: String(fields.employeeId) }) }, requiredPermissions: permissions,
    ...(!create && { target: { Model: Advance, id: entityId } }), audit: { entityType: "EmployeeAdvance", entityId, action: namespace, changedFields: ["advance", "status"] },
    execute: async ({ scope, session, resource }) => {
      const row = resource || new Advance({ _id: entityId, createdBy: scope.userId, requestedByName: req.user.fullName, contractVersion: 2 });
      if (row.contractVersion !== 2) fail(409, "Legacy advance requests require a reviewed migration before their terms can change");
      if (create || action === "update") {
        if (!create && (row.approvalStatus !== "pending" || String(row.createdBy) !== scope.userId)) fail(403, "Only the request author can edit a requested advance");
        if (!create && String(row.employeeId) !== String(fields.employeeId)) fail(400, "The employee cannot change after a request is created");
        const employee = await employeeRecord(scope, fields.employeeId, { session });
        if (fields.requestedOn < employee.joiningDate) fail(400, "The advance date cannot predate employment");
        if (fields.preferredPaymentMode === "other") await approvedOtherMode(scope, fields.preferredOtherModeCode, fields.requestedOn, session);
        Object.assign(row, fields, { updatedBy: scope.userId });
        for (const field of ["recoveryStartPeriod", "scheduledRecoveryPaise", "recoveryConsent", "preferredOtherModeCode"]) if (!Object.hasOwn(fields, field)) row[field] = undefined;
        if (create) await row.save({ session }); row.approvalStatus = "pending";
      } else if (action === "cancel") {
        if (!["pending", "approved"].includes(row.approvalStatus) || await Payment.exists(hrFilter(scope, { advanceId: row._id })).session(session)) fail(409, "Only an unpaid requested or approved advance can be cancelled");
        Object.assign(row, fields, { approvalStatus: "cancelled", cancelledBy: scope.userId, cancelledByName: req.user.fullName, cancelledAt: new Date() });
      } else {
        if (row.approvalStatus !== "pending") fail(409, "Only a requested advance can be reviewed");
        if (String(row.createdBy) === scope.userId) fail(403, "A different authorized user must approve or reject this request");
        Object.assign(row, fields, { approvalStatus: action === "approve" ? "approved" : "rejected", approvedBy: scope.userId, approvedByName: req.user.fullName, approvedAt: new Date() });
      }
      row.updatedBy = scope.userId; await row.save({ session }); return [{ entityType: "EmployeeAdvance", entityId: row._id }];
    } });
}
export async function effectiveSettings(scope, date, session = null) { return Settings.findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: date } })).sort({ effectiveFrom: -1 }).session(session); }
export async function approvedOtherMode(scope, code, date, session) {
  const settings = await effectiveSettings(scope, date, session), mode = settings?.configuration.advancePaymentModes?.find(mode => mode.code === code);
  if (!mode) fail(400, "Select a company-approved payment mode effective on this date");
  return { settingsId: settings._id, code: mode.code, label: mode.label, reviewReference: mode.reviewReference };
}
export async function recoveryPlan(scope, employeeId, period, availableNetPaise, session, excludePayrollId = null) {
  const settings = await effectiveSettings(scope, `${period}-01`, session), rows = await Advance.find(hrFilter(scope, { employeeId, approvalStatus: "approved" })).session(session).maxTimeMS(5000).lean();
  const facts = await advanceFacts(scope, rows.map(row => row._id), { session, period, excludePayrollId, timezone: settings?.configuration.timezone || "UTC" });
  const plan = planAdvanceRecoveries({ period, availableNetPaise, configuration: settings?.configuration?.toObject(), advances: rows.map(row => ({ ...row, facts: facts.get(String(row._id)) })) });
  if (plan.lines.length > 100) fail(422, "This employee's advance history requires review before payroll recovery");
  return plan;
}
export async function previewRecoveries(req) {
  onlyKeys(req.query, ["employeeId", "period", "availableNetPaise"]);
  const employee = employeeId(req.query.employeeId), period = req.query.period, available = req.query.availableNetPaise;
  if (typeof period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || typeof available !== "string" || !/^\d{1,16}$/.test(available) || !Number.isSafeInteger(Number(available))) fail(400, "Choose a valid payroll month and available net salary in paise");
  return snapshot(async session => { await employeeRecord(req.hrActor, employee, { session }); return recoveryPlan(req.hrActor, employee, period, Number(available), session); });
}
export async function applyRecoveries(req) {
  onlyKeys(req.query, []); onlyKeys(req.body, []);
  const payrollId = employeeId(req.params.payrollId), namespace = "advance.applyRecoveries", key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key); await assertAdvanceConstraints();
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, payload: {}, expectedVersion: expectedVersion(req.get("If-Match")), requiredPermissions: [P.advances.view, P.payroll.view, P.payroll.calculate], target: { Model: Payroll, id: payrollId }, audit: { entityType: "EmployeePayroll", entityId: payrollId, action: namespace, changedFields: ["advance"] },
    execute: async ({ resource, session, scope }) => {
      if (resource.calculationVersion === "employee-payroll-v1" && resource.status === "draft") {
        const { saveCalculatedDraft } = await import("./payrollCalculation.service.js");
        await saveCalculatedDraft(resource, scope, session, req.hrConfiguration.timezone);
        return [{ entityType: "EmployeePayroll", entityId: resource._id }];
      }
      if (resource.status !== "draft" || resource.calculationInvalidation && resource.calculationInvalidation.reason !== "advance_changed") fail(409, "Recalculate the draft salary and attendance before applying advance recoveries");
      const old = resource.recoveries; resource.recoveries = [];
      const available = payrollAmounts(resource).netPayablePaise; resource.recoveries = old;
      const plan = await recoveryPlan(scope, resource.employeeId, resource.payrollPeriod, available, session, resource._id);
      if (!plan.ready) fail(409, plan.blockers.join(" "));
      const settings = await effectiveSettings(scope, `${resource.payrollPeriod}-01`, session);
      if (String(resource.settingsId) !== String(settings._id)) fail(409, "Refresh the draft payroll policy before applying recoveries");
      resource.recoveries = plan.lines; resource.calculationInvalidation = undefined; resource.updatedBy = scope.userId; await resource.save({ session });
      return [{ entityType: "EmployeePayroll", entityId: resource._id }];
    } });
}
