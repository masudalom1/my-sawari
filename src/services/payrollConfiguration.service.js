import mongoose from "mongoose";
import Settings from "../models/employeePayrollSettings.model.js";
import Salary from "../models/employeeSalaryStructure.model.js";
import Attendance from "../models/employeeAttendance.model.js";
import { employeeRecord } from "./employee.service.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeeId, expectedVersion, onlyKeys } from "./employeeContract.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { isLocalDate } from "../models/employeeSchema.js";
import { payrollConfigurationReadiness } from "../../shared/payrollConfiguration.mjs";
import { calculateSalaryPreview } from "../../shared/salaryCalculation.mjs";
import { companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import ApiError from "../utils/ApiError.js";
import { getRedisReadCache } from "../realtime/redisReadCache.js";
import { assertEmployeeModelConstraints } from "./hrConstraints.service.js";

const invalid = message => { throw new ApiError(400, message); };
const clean = row => { const value = row.toObject({ virtuals: false }); delete value.company; delete value.__v; value.id = String(value._id); delete value._id; return value; };
function query(req) {
  onlyKeys(req.query, ["limit", "beforeRevision", "effectiveOn"]);
  if (Object.values(req.query).some(value => typeof value !== "string") || req.query.limit && (!/^[1-9]\d?$/.test(req.query.limit) || Number(req.query.limit) > 50) || req.query.beforeRevision && !/^[1-9]\d{0,8}$/.test(req.query.beforeRevision) || req.query.effectiveOn && !isLocalDate(req.query.effectiveOn)) invalid("Invalid salary/settings history query");
  return { limit: Number(req.query.limit || 20), before: req.query.beforeRevision ? Number(req.query.beforeRevision) : null, effectiveOn: req.query.effectiveOn || companyAttendanceDate(new Date(), req.hrConfiguration.timezone) };
}
export async function readPayrollConfiguration(req, salary = false) {
  const options = query(req), Model = salary ? Salary : Settings;
  const employee = salary ? await employeeRecord(req.hrActor, req.params.id) : null;
  const filter = hrFilter(req.hrActor, employee ? { employeeId: employee._id } : {});
  const rows = await Model.find({ $and: [filter, ...(options.before ? [{ revision: { $lt: options.before } }] : [])] }).sort({ revision: -1 }).limit(options.limit + 1).maxTimeMS(5000);
  const effective = await Model.findOne({ $and: [filter, { status: "approved", effectiveFrom: { $lte: options.effectiveOn } }] }).sort({ effectiveFrom: -1 }).maxTimeMS(5000);
  return { items: rows.slice(0, options.limit).map(clean), effective: effective ? clean(effective) : null, effectiveOn: options.effectiveOn, next: rows.length > options.limit ? { beforeRevision: rows[options.limit - 1].revision } : null,
    ...(!salary && { readiness: effective?.configurationVersion === 2 ? payrollConfigurationReadiness(effective.configuration.toObject()) : { ready: false, missing: ["version2Review"], invalid: [] }, payrollTimezone: req.hrConfiguration.timezone }) };
}
function draftFields(body, salary) {
  onlyKeys(body, salary ? ["effectiveFrom", "revisionReason", "components", "paymentCycle", "paymentDue", "overtimeEligible", "applicableStatutoryCodes"] : ["effectiveFrom", "changeReason", "configuration"]);
  if (!isLocalDate(body.effectiveFrom)) invalid("A valid effective date is required");
  const reason = salary ? body.revisionReason : body.changeReason;
  if (typeof reason !== "string" || !reason.trim() || reason.length > 500) invalid("A revision reason of up to 500 characters is required");
  if (salary) {
    if (!Array.isArray(body.components) || !body.components.length || body.components.length > 50) invalid("Define between 1 and 50 salary components");
    for (const line of body.components) {
      onlyKeys(line, ["code", "label", "category", "type", "monthlyAmountPaise", "proratable"]);
      if (!Number.isSafeInteger(line.monthlyAmountPaise) || line.monthlyAmountPaise < 0 || typeof line.proratable !== "boolean" || typeof line.code !== "string" || typeof line.label !== "string") invalid("Components require exact integer paise and explicit proration");
    }
    if (typeof body.overtimeEligible !== "boolean" || !Array.isArray(body.applicableStatutoryCodes) || !["company", "monthly"].includes(body.paymentCycle)) invalid("Review payment terms, overtime and statutory applicability");
    if (body.paymentDue) onlyKeys(body.paymentDue, ["dayOfMonth", "monthOffset", "nonWorkingDayRule"]);
    return { ...structuredClone(body), contractVersion: 2 };
  }
  if (!body.effectiveFrom.endsWith("-01")) invalid("Company policies must take effect on the first day of a month");
  // strict Mongoose subdocuments reject unknown nested keys. The HTTP contract
  // additionally prevents scalar casting (e.g. a string rate becoming a number).
  const configuration = body.configuration;
  if (configuration?.policyVersion !== 2) invalid("New company policies require configuration version 2");
  const readiness = payrollConfigurationReadiness(configuration);
  if (!readiness.ready) invalid(`Complete the reviewed company policies: ${[...readiness.missing, ...readiness.invalid].join(", ")}`);
  return { ...structuredClone(body), configurationVersion: 2 };
}
export async function writePayrollConfiguration(req, { salary = false, action = "create" } = {}) {
  onlyKeys(req.query, []);
  const Model = salary ? Salary : Settings, creating = action === "create", decision = ["approve", "reject"].includes(action);
  const fields = decision ? (() => { onlyKeys(req.body, ["approvalReference"]); if (typeof req.body.approvalReference !== "string" || !req.body.approvalReference.trim() || req.body.approvalReference.length > 120) invalid("A review reference is required"); return { approvalReference: req.body.approvalReference.trim() }; })() : draftFields(req.body, salary);
  const namespace = `${salary ? "salary" : "payrollSettings"}.${action}`, key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  const version = creating ? 0 : expectedVersion(req.get("If-Match"));
  const entityId = creating ? new mongoose.Types.ObjectId() : employeeId(salary ? req.params.salaryId : req.params.settingsId);
  const employee = salary ? employeeId(req.params.id) : null;
  const permissions = salary ? [P.compensation.view, decision ? P.compensation.approve : P.compensation.create] : [P.payrollSettings.view, P.payrollSettings.edit, ...(decision ? [P.payroll.approve] : [])];
  const receipt = await executeHrOperation({ scope: req.hrActor, commandNamespace: namespace, idempotencyKey: key, payload: { ...(employee && { employeeId: String(employee) }), ...fields }, expectedVersion: version, requiredPermissions: permissions,
    ...(!creating && { target: { Model, id: entityId } }), audit: { entityType: salary ? "Employee" : Model.modelName, entityId: employee || entityId, action: namespace, changedFields: [salary ? "salaryStructure" : "settings", ...(decision ? ["status"] : [])] },
    execute: async ({ scope, session, resource }) => {
      if (employee) await employeeRecord(scope, employee, { session });
      if (resource && employee && String(resource.employeeId) !== String(employee)) throw new ApiError(404, "Salary revision not found");
      if (resource && resource.status !== "draft") throw new ApiError(409, "Reviewed salary and settings history cannot be overwritten");
      if (resource && !decision && String(resource.createdBy) !== scope.userId) throw new ApiError(403, "Only the draft author can edit it; a separate reviewer can approve or reject it");
      let row = resource;
      if (creating) {
        const filter = hrFilter(scope, employee ? { employeeId: employee } : {});
        if (await Model.exists({ $and: [filter, { status: "draft" }] }).session(session)) throw new ApiError(409, "An open draft already exists; edit it or have it reviewed first");
        const latest = await Model.findOne(filter).sort({ revision: -1 }).session(session);
        const approved = await Model.findOne({ $and: [filter, { status: "approved" }] }).sort({ effectiveFrom: -1 }).session(session);
        row = new Model({ _id: entityId, ...(employee && { employeeId: employee }), revision: (latest?.revision || 0) + 1, supersedes: approved?._id, createdBy: scope.userId });
      }
      if (decision) {
        if (String(row.createdBy) === scope.userId) throw new ApiError(403, "A different authorized user must review this draft");
        if (action === "approve" && (salary ? row.contractVersion !== 2 : row.configurationVersion !== 2)) throw new ApiError(409, "The draft author must complete the current policy, payment and statutory review fields before approval");
        row.status = action === "approve" ? "approved" : "rejected";
        row.approvalReference = fields.approvalReference;
        row.approvedBy = scope.userId; row.approvedAt = new Date();
      } else {
        if (salary && fields.effectiveFrom < (await employeeRecord(scope, employee, { session })).joiningDate) invalid("Salary cannot start before the employee's joining date");
        Object.assign(row, fields);
        // Explicitly clear optional terms when returning to company payment terms.
        if (salary && fields.paymentCycle === "company") row.paymentDue = undefined;
      }
      row.updatedBy = scope.userId; await row.save({ session });
      return [{ entityType: Model.modelName, entityId: row._id }];
    } });
  // Only the authorized compact employee summary uses Redis. Sensitive policy,
  // salary and preview reads are always private/no-store.
  try { await getRedisReadCache()?.invalidate(["hr-employees:shared-v2"]); } catch { /* TTL remains bounded; a committed command must keep its receipt. */ }
  return receipt;
}
export async function salaryPreview(req) {
  onlyKeys(req.query, ["period"]);
  if (typeof req.query.period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.period)) invalid("Choose a valid payroll period");
  await assertEmployeeModelConstraints();
  return mongoose.connection.transaction(async session => {
    const employee = await employeeRecord(req.hrActor, req.params.id, { session }), period = req.query.period;
    const first = `${period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0); const last = end.toISOString().slice(0, 10);
    const settings = await Settings.findOne(hrFilter(req.hrActor, { status: "approved", effectiveFrom: { $lte: first } })).sort({ effectiveFrom: -1 }).session(session).lean();
    const filter = hrFilter(req.hrActor, { employeeId: employee._id, status: "approved" });
    const prior = await Salary.findOne({ $and: [filter, { effectiveFrom: { $lte: first } }] }).sort({ effectiveFrom: -1 }).session(session).lean();
    const within = await Salary.find({ $and: [filter, { effectiveFrom: { $gt: first, $lte: last } }] }).sort({ effectiveFrom: 1 }).limit(31).session(session).lean();
    const attendance = await Attendance.find(hrFilter(req.hrActor, { employeeId: employee._id, localDate: { $gte: first, $lte: last } })).select("localDate status approvalStatus intervals overtimeMinutes leaveType").limit(31).session(session).lean();
    try { return calculateSalaryPreview({ period, employee, settings, structures: [...within, ...(prior ? [prior] : [])], attendance }); }
    catch (error) { if (error instanceof RangeError || /working payment date/.test(error.message)) throw new ApiError(422, error.message); throw error; }
  }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
}
