import mongoose from "mongoose";
import Assessment from "../models/employeeStatutoryAssessment.model.js";
import { employeeId, onlyKeys, expectedVersion } from "./employeeContract.service.js";
import { employeeRecord } from "./employee.service.js";
import { hrFilter } from "./hrAccess.service.js";
import { adjustmentSettings } from "./adjustmentEligibility.service.js";
import { validPayrollPeriod } from "./payrollCalculation.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { assertPayrollEngineConstraints } from "./hrConstraints.service.js";
import { STATUTORY_CODES } from "../../shared/payrollConfiguration.mjs";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import ApiError from "../utils/ApiError.js";
const fail = (code, message) => { throw new ApiError(code, message); };
const text = (value, max) => { if (typeof value !== "string" || !value.trim() || value.length > max) fail(400, "A documented statutory assessment reference/reason is required"); return value.trim(); };
export async function readStatutoryAssessments(req) {
  onlyKeys(req.query, ["employeeId", "period", "code", "beforeRevision", "limit"]);
  const employee = employeeId(req.query.employeeId), period = req.query.period, limit = Number(req.query.limit || 25);
  if (!validPayrollPeriod(period) || req.query.code && !STATUTORY_CODES.includes(req.query.code) || !Number.isInteger(limit) || limit < 1 || limit > 50 || req.query.beforeRevision && (!req.query.code || !/^[1-9]\d{0,8}$/.test(req.query.beforeRevision))) fail(400, "Choose valid employee/month statutory history filters");
  await employeeRecord(req.hrActor, employee);
  const rows = await Assessment.find(hrFilter(req.hrActor, { employeeId: employee, payrollPeriod: period, ...(req.query.code && { code: req.query.code }), ...(req.query.beforeRevision && { revision: { $lt: Number(req.query.beforeRevision) } }) })).sort({ code: 1, revision: -1 }).limit(limit + 1).maxTimeMS(5000).lean();
  return { assessments: rows.slice(0, limit).map(({ company, updatedBy, ...row }) => ({ ...row, id: String(row._id) })), hasMore: rows.length > limit };
}
export async function writeStatutoryAssessment(req, action) {
  onlyKeys(req.query, []); const creating = action === "create";
  onlyKeys(req.body, creating ? ["employeeId", "period", "code", "amountPaise", "reason", "evidenceReference", "ruleVersionReference"] : ["approvalReference"]);
  let fields;
  if (creating) {
    if (!validPayrollPeriod(req.body.period) || !STATUTORY_CODES.includes(req.body.code) || !Number.isSafeInteger(req.body.amountPaise) || req.body.amountPaise < 0) fail(400, "Use a valid month, applicable statutory code and nonnegative exact integer paise");
    fields = { employeeId: String(employeeId(req.body.employeeId)), payrollPeriod: req.body.period, code: req.body.code, amountPaise: req.body.amountPaise, reason: text(req.body.reason, 500), evidenceReference: text(req.body.evidenceReference, 500), ruleVersionReference: text(req.body.ruleVersionReference, 120) };
  } else fields = { approvalReference: text(req.body.approvalReference, 120) };
  const id = creating ? new mongoose.Types.ObjectId() : employeeId(req.params.assessmentId), namespace = `payrollStatutory.${action}`, key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key); await assertPayrollEngineConstraints();
  return executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, expectedVersion: creating ? 0 : expectedVersion(req.get("If-Match")), payload: fields, requiredPermissions: [P.payroll.view, creating ? P.payroll.calculate : P.payroll.approve], ...(!creating && { target: { Model: Assessment, id } }), audit: { entityType: "EmployeeStatutoryAssessment", entityId: id, action: namespace, changedFields: ["payroll"] },
    execute: async ({ scope, session, resource }) => {
      let row = resource;
      if (creating) {
        await employeeRecord(scope, fields.employeeId, { session });
        const filter = hrFilter(scope, { employeeId: new mongoose.Types.ObjectId(fields.employeeId), payrollPeriod: fields.payrollPeriod, code: fields.code });
        if (await Assessment.exists({ ...filter, status: "draft" }).session(session)) fail(409, "An assessment draft already exists for this employee, month and statutory code");
        const latest = await Assessment.findOne(filter).sort({ revision: -1 }).session(session), approved = await Assessment.findOne({ ...filter, status: "approved" }).sort({ revision: -1 }).session(session), settings = await adjustmentSettings(scope, fields.payrollPeriod, session);
        if (!settings) fail(409, "Approve the company's external statutory rule first");
        row = new Assessment({ _id: id, ...fields, revision: (latest?.revision || 0) + 1, supersedes: approved?._id, settingsId: settings._id, createdBy: scope.userId });
      } else {
        if (row.status !== "draft" || String(row.createdBy) === scope.userId) fail(403, "A different authorized reviewer must review an open statutory assessment");
        Object.assign(row, fields, { status: action === "approve" ? "approved" : "rejected", approvedBy: scope.userId, approvedAt: new Date() });
      }
      row.updatedBy = scope.userId; await row.save({ session }); return [{ entityType: "EmployeeStatutoryAssessment", entityId: row._id }];
    } });
}
