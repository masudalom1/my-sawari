import mongoose from "mongoose";
import Payroll from "../models/employeePayroll.model.js";
import Payment from "../models/employeePayment.model.js";
import Audit from "../models/employeeAuditLog.model.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeeId, expectedVersion, onlyKeys } from "./employeeContract.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { employeeRecord } from "./employee.service.js";
import { payrollRecord, payrollPresentation } from "./payroll.service.js";
import { saveCalculatedDraft, verifyFrozenPayroll, validPayrollPeriod } from "./payrollCalculation.service.js";
import { advancePaymentFields } from "./advanceContract.service.js";
import { approvedOtherMode } from "./advance.service.js";
import { attendanceClock } from "./attendanceContract.service.js";
import { writeAdjustment } from "./adjustment.service.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import { resolveRequestPermissions } from "./permissionResolver.js";
import ApiError from "../utils/ApiError.js";

const fail = (status, message) => { throw new ApiError(status, message); };
const reference = (value, max = 120) => { if (typeof value !== "string" || !value.trim() || value.length > max) fail(400, "A documented payroll reference/reason is required"); return value.trim(); };
export function payrollBatch(values, field = "employeeId") {
  if (!Array.isArray(values) || !values.length || values.length > 10) fail(400, "Select between one and ten records per atomic payroll batch");
  const rows = values.map(value => {
    if (field === "employeeId") return { employeeId: String(employeeId(value)) };
    onlyKeys(value, ["id", "version"]);
    if (!Number.isSafeInteger(value.version) || value.version < 0) fail(400, "Every selected payroll needs its current version");
    return { id: String(employeeId(value.id)), version: value.version };
  }).sort((a, b) => (a[field] || a.id).localeCompare(b[field] || b.id));
  if (new Set(rows.map(row => row[field] || row.id)).size !== rows.length) fail(400, "Duplicate payroll batch selections are not allowed");
  return rows;
}
export async function generateMonthlyPayroll(req) {
  onlyKeys(req.query, []); onlyKeys(req.body, ["period", "employeeIds"]);
  if (!validPayrollPeriod(req.body.period)) fail(400, "Choose a valid payroll month");
  const selections = payrollBatch(req.body.employeeIds), period = req.body.period, namespace = "payroll.generate", key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  const batchId = new mongoose.Types.ObjectId();
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, payload: { period, selections }, expectedVersion: 0, requiredPermissions: [P.payroll.view, P.payroll.calculate], audit: { entityType: "PayrollBatch", entityId: batchId, action: namespace, changedFields: ["payroll"] },
    execute: async ({ scope, session, operationId }) => {
      const resources = [], end = new Date(`${period}-01T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
      for (const selected of selections) {
        const employee = await employeeRecord(scope, selected.employeeId, { session });
        if (employee.joiningDate > end.toISOString().slice(0, 10) || employee.leavingDate && employee.leavingDate < `${period}-01`) fail(409, "A selected employee has no employment dates in this month");
        let row = await Payroll.findOne(hrFilter(scope, { employeeId: employee._id, payrollPeriod: period })).session(session);
        if (!row) {
          row = new Payroll({ employeeId: employee._id, payrollPeriod: period, createdBy: scope.userId, workflowVersion: 1, reviewState: "draft" });
          await saveCalculatedDraft(row, scope, session, req.hrConfiguration.timezone);
          await Audit.create([{ actor: scope.userId, entityType: "EmployeePayroll", entityId: row._id, action: namespace, operationId, changedFields: ["payroll"] }], { session });
        }
        resources.push({ entityType: "EmployeePayroll", entityId: row._id });
      }
      return resources;
    } });
}
async function transitionPayroll(row, action, fields, scope, session, timezone) {
  if (action === "submit") {
    if (row.status !== "draft" || row.reviewState === "pending_approval") fail(409, "Submit a current draft payroll");
    row.workflowVersion = 1; await saveCalculatedDraft(row, scope, session, timezone);
    const calculation = verifyFrozenPayroll(row); if (!calculation.ready) fail(409, calculation.blockers.join(" "));
    Object.assign(row, { reviewState: "pending_approval", submittedBy: scope.userId, submittedAt: new Date(), submittedSourceHash: row.sourceHash });
  } else if (action === "return") {
    if (row.status !== "draft" || row.reviewState !== "pending_approval") fail(409, "Only a pending payroll can be returned for correction");
    row.reviewState = "draft"; row.submittedBy = undefined; row.submittedAt = undefined; row.submittedSourceHash = undefined; row.reviewReturnReason = fields.reason;
  } else if (action === "approve") {
    if (row.status !== "draft" || row.workflowVersion !== 1 || row.reviewState !== "pending_approval" || row.calculationInvalidation) fail(409, "Submit an unchanged ready calculation before approval");
    if ([String(row.createdBy), String(row.submittedBy)].includes(scope.userId)) fail(403, "A separate authorized reviewer must approve payroll");
    Object.assign(row, { status: "approved", approvedBy: scope.userId, approvedAt: new Date(), approvalReference: fields.approvalReference });
  } else if (action === "post") {
    if (row.status !== "approved") fail(409, "Only approved payroll can be finalized for payment");
    Object.assign(row, { status: "posted", postedBy: scope.userId, postedAt: new Date() });
  } else if (action === "cancel") {
    if (row.status === "voided") fail(409, "Payroll is already cancelled");
    Object.assign(row, { status: "voided", voidedBy: scope.userId, voidedAt: new Date(), voidReason: fields.reason });
  }
  row.updatedBy = scope.userId; await row.save({ session });
}
export async function payrollWorkflowCommand(req, action, bulk = false) {
  onlyKeys(req.query, []); onlyKeys(req.body, [...(bulk ? ["payrolls"] : []), ...(action === "approve" ? ["approvalReference"] : ["return", "cancel"].includes(action) ? ["reason"] : [])]);
  const fields = action === "approve" ? { approvalReference: reference(req.body.approvalReference) } : ["return", "cancel"].includes(action) ? { reason: reference(req.body.reason, 500) } : {};
  const selections = bulk ? payrollBatch(req.body.payrolls, "id") : [{ id: String(employeeId(req.params.id)), version: expectedVersion(req.get("If-Match")) }];
  const permission = action === "submit" ? P.payroll.calculate : action === "post" ? P.payroll.post : action === "cancel" ? P.payroll.reopen : P.payroll.approve;
  const namespace = `payroll.${bulk ? "bulkApprove" : action}`, key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, payload: { ...fields, ...(bulk && { selections }) }, expectedVersion: bulk ? 0 : selections[0].version, requiredPermissions: [P.payroll.view, permission], ...(!bulk && { target: { Model: Payroll, id: selections[0].id } }), audit: { entityType: bulk ? "PayrollBatch" : "EmployeePayroll", entityId: bulk ? new mongoose.Types.ObjectId() : selections[0].id, action: namespace, changedFields: ["payroll", "status"] },
    execute: async ({ scope, session, operationId, resource }) => {
      const resources = [];
      for (const selected of selections) {
        const row = resource || await payrollRecord(scope, selected.id, session);
        if (bulk && row.version !== selected.version) fail(409, "A selected payroll changed; refresh the batch");
        await transitionPayroll(row, action, fields, scope, session, req.hrConfiguration.timezone);
        if (bulk) await Audit.create([{ actor: scope.userId, entityType: "EmployeePayroll", entityId: row._id, action: namespace, operationId, previousVersion: selected.version, nextVersion: row.version, changedFields: ["payroll", "status"] }], { session });
        resources.push({ entityType: "EmployeePayroll", entityId: row._id });
      }
      return resources;
    } });
}
export async function recordSalaryPayment(req, reversing = false) {
  onlyKeys(req.query, []);
  const fields = advancePaymentFields(req.body, req.hrConfiguration.timezone), id = employeeId(req.params.id), namespace = reversing ? "payroll.reversePayment" : "payroll.recordPayment", key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, expectedVersion: expectedVersion(req.get("If-Match")), payload: { ...fields, ...(reversing && { paymentId: String(employeeId(req.params.paymentId)) }) }, requiredPermissions: [P.payroll.view, P.employeePayments.view, ...(reversing ? [P.employeePayments.reverse] : [P.employeePayments.create, P.employeePayments.confirm])], target: { Model: Payroll, id }, audit: { entityType: "EmployeePayroll", entityId: id, action: namespace, changedFields: ["payment"] },
    execute: async ({ scope, session, resource, operationId }) => {
      if (resource.status !== "posted") fail(409, "Finalize approved payroll for payment before recording a salary transaction");
      const original = reversing ? await Payment.findOne(hrFilter(scope, { _id: employeeId(req.params.paymentId), employeeId: resource.employeeId, payrollId: resource._id, kind: "salary", reversesPaymentId: null })).session(session) : null;
      if (reversing && (!original || original.amountPaise !== fields.amountPaise)) fail(409, "Reverse the exact original salary payment amount");
      const otherMethod = fields.method === "other" ? await approvedOtherMode(scope, fields.otherModeCode, fields.paidOn, session) : undefined;
      const payment = new Payment({ employeeId: resource.employeeId, payrollId: resource._id, kind: "salary", contractVersion: 2, operationId, amountPaise: fields.amountPaise, paidAt: attendanceClock(fields.paidOn, "00:00", req.hrConfiguration.timezone), method: fields.method, otherMethod, ...(original && { reversesPaymentId: original._id }), cashMovement: { source: "manual_voucher", reference: fields.transactionReference }, remarks: fields.remarks, reviewReference: fields.reviewReference, confirmedBy: scope.userId, confirmedAt: new Date(), paidByName: req.user.fullName, createdBy: scope.userId, updatedBy: scope.userId });
      await payment.save({ session });
      return [{ entityType: "EmployeePayroll", entityId: resource._id }, { entityType: "EmployeePayment", entityId: payment._id }];
    } });
}
export async function requestPayrollCorrection(req) { return writeAdjustment(req, "create", { correctionPayrollId: req.params.id }); }
export async function payrollWorkflowHistory(req) {
  onlyKeys(req.query, []);
  return mongoose.connection.transaction(async session => {
    const row = await payrollRecord(req.hrActor, req.params.id, session), grants = (await resolveRequestPermissions(req)).effectivePermissions;
    const events = grants[P.employeeAudit.view] ? await Audit.find(hrFilter(req.hrActor, { entityType: "EmployeePayroll", entityId: row._id })).select("action createdAt previousVersion nextVersion").sort({ createdAt: -1, _id: -1 }).limit(50).session(session).lean() : [];
    const payments = grants[P.employeePayments.view] ? await Payment.find(hrFilter(req.hrActor, { payrollId: row._id, kind: "salary" })).select("amountPaise paidAt method reversesPaymentId cashMovement.reference").sort({ paidAt: -1, _id: -1 }).limit(50).session(session).lean() : undefined;
    const corrections = grants[P.payrollAdjustments.view] ? await mongoose.model("EmployeeAdjustment").find(hrFilter(req.hrActor, { correctsPayrollId: row._id })).select("payrollPeriod amountPaise approvalStatus kind reason").sort({ createdAt: -1 }).limit(25).session(session).lean() : undefined;
    return { events, ...(payments && { payments }), ...(corrections && { corrections }) };
  }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
}
export async function salarySlip(req) {
  onlyKeys(req.query, []);
  return mongoose.connection.transaction(async session => {
    const row = await payrollRecord(req.hrActor, req.params.id, session);
    if (!["approved", "posted"].includes(row.status)) fail(409, "A salary slip requires finalized approved payroll");
    const permissions = (await resolveRequestPermissions(req)).effectivePermissions;
    return { companyName: req.hrConfiguration.displayName, payroll: await payrollPresentation(row, req.hrActor, session, { timezone: req.hrConfiguration.timezone, payments: permissions[P.employeePayments.view] === true, detail: true }), approvedAt: row.approvedAt, approvalReference: row.approvalReference, sourceHash: row.sourceHash };
  }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
}
