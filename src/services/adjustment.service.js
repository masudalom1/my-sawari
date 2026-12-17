import mongoose from "mongoose";
import Adjustment from "../models/employeeAdjustment.model.js";
import Employee from "../models/employee.model.js";
import Payroll from "../models/employeePayroll.model.js";
import Audit from "../models/employeeAuditLog.model.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeeId, expectedVersion, onlyKeys } from "./employeeContract.service.js";
import { employeeRecord } from "./employee.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { assertAdjustmentConstraints, assertPayrollWorkflowConstraints } from "./hrConstraints.service.js";
import { ADJUSTMENT_TYPES, adjustmentEffect } from "../../shared/employeeAdjustments.mjs";
import { adjustmentSettings, eligiblePayrollAdjustments, validateAdjustmentEligibility } from "./adjustmentEligibility.service.js";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { isLocalDate } from "../models/employeeSchema.js";
import { decimalInteger } from "./employeeBalances.service.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import ApiError from "../utils/ApiError.js";

const fail = (code, message) => { throw new ApiError(code, message); };
const periodValid = value => typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) && value >= "2000-01" && value <= "2199-12";
const required = (value, max, label) => { if (typeof value !== "string" || !value.trim() || value.length > max) fail(400, `Enter ${label} (up to ${max} characters)`); return value.trim(); };
export const ADJUSTMENT_READ = P.payrollAdjustments.view;
export async function adjustmentRecord(scope, value, session = null, evidence = false) {
  const row = await Adjustment.findOne(hrFilter(scope, { _id: employeeId(value) })).select(evidence ? "+evidence" : "").session(session).maxTimeMS(5000);
  if (!row) fail(404, "Adjustment not found"); return row;
}
export function adjustmentFields(body, timezone, reversal = null) {
  onlyKeys(body, ["employeeId", "adjustmentType", "amountPaise", "payrollPeriod", "adjustmentDate", "reason", "description", "evidenceReference", "policyReference", "deductionAuthorization", "incidentOn"]);
  const type = reversal?.adjustmentType || body.adjustmentType;
  if (!Object.hasOwn(ADJUSTMENT_TYPES, type || "") || !periodValid(body.payrollPeriod) || !isLocalDate(body.adjustmentDate) || body.adjustmentDate > companyAttendanceDate(new Date(), timezone)) fail(400, "Choose a valid type, payroll month and adjustment date");
  const amount = reversal?.amountPaise ?? body.amountPaise;
  if (!Number.isSafeInteger(amount) || amount <= 0) fail(400, "Amount must be positive exact integer paise");
  if (reversal && (body.employeeId !== undefined && body.employeeId !== String(reversal.employeeId) || body.adjustmentType !== undefined && body.adjustmentType !== type || body.amountPaise !== undefined && body.amountPaise !== amount)) fail(400, "A reversal must retain the original employee, type and full amount");
  const row = { employeeId: String(employeeId(reversal?.employeeId || body.employeeId)), adjustmentType: type, code: type.toUpperCase(), kind: ADJUSTMENT_TYPES[type], amountPaise: amount, payrollPeriod: body.payrollPeriod, adjustmentDate: body.adjustmentDate,
    reason: required(body.reason, 500, "a reason"), description: body.description === undefined ? "" : typeof body.description === "string" && body.description.length <= 2000 ? body.description.trim() : fail(400, "Description is too long"), evidenceReference: required(body.evidenceReference, 500, "a supporting evidence reference"), policyReference: required(body.policyReference, 120, "the applicable company policy reference"), entryType: reversal ? "reversal" : "standard", ...(reversal && { reversesAdjustmentId: String(reversal._id) }) };
  if (adjustmentEffect(row) < 0) {
    const auth = body.deductionAuthorization; onlyKeys(auth, ["policyCode", "authorizationReference", "employeeNoticeReference", "employeeResponseReference", "lawfulConfirmed"]);
    if (auth.lawfulConfirmed !== true) fail(400, "Confirm the individually authorized lawful deduction");
    row.deductionAuthorization = { policyCode: required(auth.policyCode, 40, "a reviewed deduction rule"), authorizationReference: required(auth.authorizationReference, 120, "the individual authorization"), employeeNoticeReference: required(auth.employeeNoticeReference, 120, "the employee notice reference"), employeeResponseReference: required(auth.employeeResponseReference, 120, "the reviewed employee response reference"), lawfulConfirmed: true };
    if (row.kind === "penalty") { if (!isLocalDate(body.incidentOn) || body.incidentOn > body.adjustmentDate) fail(400, "Choose a valid fine incident date"); row.incidentOn = body.incidentOn; }
  } else if (body.deductionAuthorization !== undefined || body.incidentOn !== undefined) fail(400, "Deduction authorization applies only to negative adjustments");
  return row;
}
const snapshot = callback => mongoose.connection.transaction(callback, { readConcern: { level: "snapshot" }, readPreference: "primary" });
const applicationPipeline = () => [
  { $lookup: { from: "employeePayrolls", let: { employee: "$employeeId", adjustment: "$_id" }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$employeeId", "$$employee"] }] }, status: { $in: ["draft", "approved", "posted"] } } }, { $unwind: "$adjustments" }, { $match: { $expr: { $eq: ["$adjustments.adjustmentId", "$$adjustment"] } } }, { $project: { _id: 1, status: 1, payrollPeriod: 1, calculationInvalidation: 1 } }, { $limit: 2 }], as: "payrollReferences" } },
  { $set: { payrollApplicationStatus: { $switch: { branches: [{ case: { $in: ["posted", "$payrollReferences.status"] }, then: "applied" }, { case: { $in: ["approved", "$payrollReferences.status"] }, then: "reserved" }, { case: { $gt: [{ $size: "$payrollReferences" }, 0] }, then: "draft" }], default: "not_applied" } }, hasEvidence: { $ne: [{ $ifNull: ["$evidence.storageKey", null] }, null] } } },
  { $project: { company: 0, evidence: 0 } },
];
const dto = row => { const { _id, ...fields } = row; return { ...fields, id: String(_id), employeeId: String(row.employeeId), createdBy: String(row.createdBy), ...(row.approvedBy && { approvedBy: String(row.approvedBy) }), ...(row.reversesAdjustmentId && { reversesAdjustmentId: String(row.reversesAdjustmentId) }), payrollReferences: (row.payrollReferences || []).map(payroll => ({ id: String(payroll._id), status: payroll.status, period: payroll.payrollPeriod, stale: Boolean(payroll.calculationInvalidation) })), evidenceUrl: row.hasEvidence ? `/employee-adjustments/${_id}/evidence` : null }; };
export async function readAdjustments(req) {
  onlyKeys(req.query, ["employeeId", "type", "month", "from", "to", "status", "applicationStatus", "page", "limit"]);
  if (Object.values(req.query).some(value => typeof value !== "string")) fail(400, "Invalid adjustment filters");
  const q = req.query, filter = {}, page = q.page === undefined ? 1 : Number(q.page), limit = q.limit === undefined ? 25 : Number(q.limit);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 50) fail(400, "Invalid adjustment pagination");
  if (q.employeeId) filter.employeeId = employeeId(q.employeeId);
  if (q.type) { if (!Object.hasOwn(ADJUSTMENT_TYPES, q.type)) fail(400, "Invalid adjustment type"); filter.adjustmentType = q.type; }
  if (q.month) { if (!periodValid(q.month)) fail(400, "Invalid payroll month"); filter.payrollPeriod = q.month; }
  if (q.status) { if (!["draft", "pending", "approved", "rejected", "cancelled"].includes(q.status)) fail(400, "Invalid approval status"); filter.approvalStatus = q.status; }
  for (const field of ["from", "to"]) if (q[field] && !isLocalDate(q[field])) fail(400, "Invalid adjustment date");
  if (q.from && q.to && q.from > q.to) fail(400, "Date range is reversed");
  if (q.from || q.to) filter.adjustmentDate = { ...(q.from && { $gte: q.from }), ...(q.to && { $lte: q.to }) };
  if (q.applicationStatus && !["not_applied", "draft", "reserved", "applied"].includes(q.applicationStatus)) fail(400, "Invalid payroll application status");
  return snapshot(async session => {
    const signed = { $multiply: [{ $toDecimal: { $toLong: "$amountPaise" } }, { $cond: [{ $eq: ["$entryType", "reversal"] }, -1, 1] }] };
    const metric = kind => ({ $sum: { $cond: [{ $and: [{ $eq: ["$approvalStatus", "approved"] }, { $in: ["$kind", kind] }] }, signed, 0] } });
    const [result] = await Adjustment.aggregate([{ $match: hrFilter(req.hrActor, filter) }, { $sort: { createdAt: -1, _id: -1 } }, ...applicationPipeline(), ...(q.applicationStatus ? [{ $match: { payrollApplicationStatus: q.applicationStatus } }] : []), { $facet: { rows: [{ $skip: (page - 1) * limit }, { $limit: limit }], metrics: [{ $group: { _id: null, count: { $sum: 1 }, incentivesPaise: metric(["incentive"]), bonusesPaise: metric(["bonus"]), deductionsPaise: metric(["deduction", "penalty"]), pendingApprovals: { $sum: { $cond: [{ $eq: ["$approvalStatus", "pending"] }, 1, 0] } } } }] } }]).session(session).option({ maxTimeMS: 8000 });
    const employees = await Employee.find(hrFilter(req.hrActor, { _id: { $in: result.rows.map(row => row.employeeId) } })).select("employeeCode fullName").session(session).lean(), identities = new Map(employees.map(row => [String(row._id), { id: String(row._id), fullName: row.fullName, employeeCode: row.employeeCode }]));
    const m = result.metrics[0] || {}, total = m.count || 0;
    return { adjustments: result.rows.map(row => ({ ...dto(row), employee: identities.get(String(row.employeeId)) || null })), metrics: { count: total, incentivesPaise: decimalInteger(m.incentivesPaise), bonusesPaise: decimalInteger(m.bonusesPaise), deductionsPaise: decimalInteger(m.deductionsPaise), pendingApprovals: m.pendingApprovals || 0 }, pagination: { page, limit, total, hasMore: page * limit < total } };
  });
}
export async function adjustmentMeta(req) {
  onlyKeys(req.query, ["q", "month"]);
  if (req.query.q !== undefined && (typeof req.query.q !== "string" || req.query.q.trim().length < 2 || req.query.q.length > 80) || req.query.month !== undefined && !periodValid(req.query.month)) fail(400, "Choose a valid payroll month or enter at least two search characters");
  const q = req.query.q?.trim().normalize("NFKC").toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), today = companyAttendanceDate(new Date(), req.hrConfiguration.timezone), month = req.query.month || today.slice(0, 7);
  const employees = q ? await Employee.find(hrFilter(req.hrActor, { $or: [{ employeeCode: new RegExp(`^${q}`) }, { searchName: new RegExp(`^${q}`) }] })).select("employeeCode fullName").sort({ employeeCode: 1 }).limit(25).maxTimeMS(5000).lean() : [];
  const settings = await adjustmentSettings(req.hrActor, month, null), policy = settings?.configuration;
  return { employees: employees.map(row => ({ id: String(row._id), fullName: row.fullName, employeeCode: row.employeeCode })), today, month, timezone: req.hrConfiguration.timezone, incentivePolicyReference: policy?.incentiveApproval?.policyReference || null, deductionPolicyReference: policy?.lawfulDeductionApproval?.policyReference || null, deductionRules: (policy?.deductionPolicy?.rules || []).map(rule => ({ code: rule.code, label: rule.label, kind: rule.kind, maxPerAdjustmentPaise: rule.maxPerAdjustmentPaise, maxPerPeriodPaise: rule.maxPerPeriodPaise })) };
}
export async function readAdjustment(req) {
  onlyKeys(req.query, []);
  return snapshot(async session => {
    const [row] = await Adjustment.aggregate([{ $match: hrFilter(req.hrActor, { _id: employeeId(req.params.id) }) }, ...applicationPipeline()]).session(session).option({ maxTimeMS: 5000 });
    if (!row) fail(404, "Adjustment not found");
    const events = await Audit.find(hrFilter(req.hrActor, { entityType: "EmployeeAdjustment", entityId: row._id })).select("action createdAt actor").sort({ createdAt: -1, _id: -1 }).limit(50).session(session).lean();
    const corrections = await Adjustment.find(hrFilter(req.hrActor, { reversesAdjustmentId: row._id })).select("payrollPeriod approvalStatus amountPaise").sort({ createdAt: -1 }).limit(20).session(session).lean();
    return { adjustment: dto(row), events: events.map(event => ({ id: String(event._id), action: event.action, at: event.createdAt })), corrections: corrections.map(item => ({ id: String(item._id), period: item.payrollPeriod, status: item.approvalStatus, amountPaise: item.amountPaise })) };
  });
}
export async function writeAdjustment(req, action, { correctionPayrollId = null } = {}) {
  onlyKeys(req.query, []); await assertAdjustmentConstraints();
  const creating = action === "create" || action === "reverse", decision = ["approve", "reject", "withdraw"].includes(action), namespace = `adjustment.${action}`, key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  const targetId = action === "create" ? null : employeeId(req.params.id), newId = new mongoose.Types.ObjectId();
  const editing = action === "update" ? await adjustmentRecord(req.hrActor, targetId) : null;
  const original = action === "reverse" ? await adjustmentRecord(req.hrActor, targetId) : editing?.entryType === "reversal" ? await adjustmentRecord(req.hrActor, editing.reversesAdjustmentId) : null;
  let fields;
  if (creating || action === "update") fields = adjustmentFields(req.body, req.hrConfiguration.timezone, original);
  else if (action === "approve") { onlyKeys(req.body, ["approvalReference"]); fields = { approvalReference: required(req.body.approvalReference, 120, "an approval reference") }; }
  else { onlyKeys(req.body, ["reason", "authorizationReference"]); fields = { decisionReason: required(req.body.reason, 500, "a decision reason"), ...(action === "withdraw" && { withdrawalReference: required(req.body.authorizationReference, 120, "a withdrawal authorization reference") }) }; }
  if (correctionPayrollId) {
    await assertPayrollWorkflowConstraints();
    if (action !== "create") fail(400, "Create a new controlled correction request");
    fields.correctsPayrollId = String(employeeId(correctionPayrollId));
  }
  const permissions = [P.payrollAdjustments.view, decision ? P.payrollAdjustments.approve : P.payrollAdjustments.create, ...(correctionPayrollId ? [P.payroll.view, P.payroll.reopen] : [])];
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, payload: fields, expectedVersion: targetId ? expectedVersion(req.get("If-Match")) : 0, requiredPermissions: permissions,
    ...(targetId && { target: { Model: Adjustment, id: targetId } }), audit: { entityType: "EmployeeAdjustment", entityId: creating ? newId : targetId, action: namespace, changedFields: ["adjustment", "status"] },
    execute: async ({ resource, scope, session, operationId }) => {
      if (resource && resource.contractVersion !== 2) fail(409, "Legacy adjustment history requires a reviewed migration");
      const row = creating ? new Adjustment({ _id: newId, contractVersion: 2, createdBy: scope.userId, createdByName: req.user.fullName }) : resource;
      if (creating || action === "update") {
        if (!creating && (row.approvalStatus !== "pending" || String(row.createdBy) !== scope.userId)) fail(403, "Only the author can edit a pending adjustment");
        if (!creating && String(row.employeeId) !== fields.employeeId) fail(409, "The employee cannot change after creation");
        await employeeRecord(scope, fields.employeeId, { session });
        const { employeeId: employee, ...terms } = fields;
        if (creating) row.employeeId = employee;
        Object.assign(row, terms);
        for (const field of ["deductionAuthorization", "incidentOn"]) if (!Object.hasOwn(fields, field)) row[field] = undefined;
        row.updatedBy = scope.userId;
        if (action === "reverse") await validateAdjustmentEligibility(row, scope, session, null, req.hrConfiguration.timezone);
        if (creating) await row.save({ session }); row.approvalStatus = "pending";
      } else if (action === "withdraw") {
        if (!["pending", "approved"].includes(row.approvalStatus) || String(row.createdBy) === scope.userId) fail(409, "An independent reviewer may withdraw a pending or unused approved adjustment");
        Object.assign(row, fields, { approvalStatus: "cancelled", withdrawnBy: scope.userId, withdrawnByName: req.user.fullName, withdrawnAt: new Date() });
      } else {
        if (row.approvalStatus !== "pending" || String(row.createdBy) === scope.userId) fail(403, "A different authorized user must review a pending adjustment");
        Object.assign(row, fields, { approvalStatus: action === "approve" ? "approved" : "rejected", approvedBy: scope.userId, approvedByName: req.user.fullName, approvedAt: new Date() });
      }
      row.updatedBy = scope.userId; await row.save({ session });
      if (correctionPayrollId) await Audit.create([{ actor: scope.userId, entityType: "EmployeePayroll", entityId: correctionPayrollId, action: "payroll.correctionRequested", operationId, changedFields: ["adjustment"] }], { session });
      return [{ entityType: "EmployeeAdjustment", entityId: row._id }];
    } });
}
export async function applyAdjustments(req) {
  onlyKeys(req.query, []); onlyKeys(req.body, []); await assertAdjustmentConstraints();
  const targetId = employeeId(req.params.payrollId), namespace = "adjustment.apply", key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, expectedVersion: expectedVersion(req.get("If-Match")), payload: {}, requiredPermissions: [P.payrollAdjustments.view, P.payroll.view, P.payroll.calculate], target: { Model: Payroll, id: targetId }, audit: { entityType: "EmployeePayroll", entityId: targetId, action: namespace, changedFields: ["adjustment"] },
    execute: async ({ resource, session, scope, operationId }) => {
      if (resource.calculationVersion === "employee-payroll-v1" && resource.status === "draft") {
        const { saveCalculatedDraft } = await import("./payrollCalculation.service.js");
        await saveCalculatedDraft(resource, scope, session, req.hrConfiguration.timezone);
        return [{ entityType: "EmployeePayroll", entityId: resource._id }];
      }
      if (resource.status !== "draft" || resource.calculationInvalidation && !["adjustment_changed", "advance_changed", "adjustment_advance_changed"].includes(resource.calculationInvalidation.reason)) fail(409, "Recalculate draft attendance, salary and policy before applying adjustments");
      const settings = await adjustmentSettings(scope, resource.payrollPeriod, session);
      if (!settings || String(settings._id) !== String(resource.settingsId)) fail(409, "Refresh the payroll policy before applying adjustments");
      const needsRecovery = resource.recoveries.length > 0 || ["advance_changed", "adjustment_advance_changed"].includes(resource.calculationInvalidation?.reason);
      resource.recoveries = [];
      const rows = await eligiblePayrollAdjustments(resource, scope, session, req.hrConfiguration.timezone);
      resource.adjustments = rows.map(row => ({ adjustmentId: row._id, code: row.code, kind: row.kind, amountPaise: row.amountPaise, reversal: row.entryType === "reversal" }));
      resource.calculationInvalidation = needsRecovery ? { reason: "advance_changed", at: new Date(), operationId } : undefined;
      resource.updatedBy = scope.userId; await resource.save({ session }); return [{ entityType: "EmployeePayroll", entityId: resource._id }];
    } });
}
