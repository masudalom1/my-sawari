import { createHash, createHmac, createCipheriv, randomBytes } from "node:crypto";
import mongoose from "mongoose";
import Employee from "../models/employee.model.js";
import EmployeeSalaryStructure from "../models/employeeSalaryStructure.model.js";
import Audit from "../models/employeeAuditLog.model.js";
import HrOperation from "../models/hrOperation.model.js";
import { hrFilter, requireActiveHrUser } from "./hrAccess.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { BASIC_PROJECTION, PRIVATE_FIELDS, basicEmployee, employeeId, expectedVersion, includePermissions } from "./employeeContract.service.js";
import { resolveRequestPermissions } from "./permissionResolver.js";
import { HR_PERMISSION_KEYS } from "../../shared/hrPermissions.mjs";
import { getRedisReadCache } from "../realtime/redisReadCache.js";
import ApiError from "../utils/ApiError.js";
import { markHrStage } from "../utils/hrDiagnostics.js";
import { employeeValidationError } from "../utils/employeeValidation.js";

export async function employeePermissions(req, permissions) {
  const access = await resolveRequestPermissions(req);
  if (permissions.some(key => access.effectivePermissions[key] !== true)) throw new ApiError(403, "You do not have permission to perform this employee action");
  return access;
}
export function employeeCommand(req, namespace, { create = false } = {}) {
  const key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  return { commandNamespace: namespace, idempotencyKey: key, expectedVersion: create ? 0 : expectedVersion(req.get("If-Match")) };
}
export async function employeeRecord(scope, id, { select = BASIC_PROJECTION, session = null } = {}) {
  const row = await Employee.findOne(hrFilter(scope, { _id: employeeId(id) })).select(select).session(session).maxTimeMS(5000);
  if (!row) throw new ApiError(404, "Employee resource not found");
  return row;
}
export async function employeeProfile(req, id, includes = []) {
  await employeePermissions(req, includePermissions(includes));
  const row = await employeeRecord(req.hrActor, id, { select: `${BASIC_PROJECTION}${includes.includes("private") ? " +dateOfBirth +currentAddress +permanentAddress +emergencyContact" : ""}${includes.includes("bank") ? " +bankDetails" : ""}${includes.includes("documents") ? " +documents" : ""}` });
  const data = { ...basicEmployee(row), alternateMobileNumber: row.alternateMobileNumber || null, createdAt: row.createdAt, updatedAt: row.updatedAt };
  if (includes.includes("private")) for (const key of PRIVATE_FIELDS) data[key] = row[key]?.toObject?.() || row[key] || null;
  if (includes.includes("bank")) data.bankDetails = row.bankDetails ? { accountHolderName: row.bankDetails.accountHolderName, bankName: row.bankDetails.bankName, ifsc: row.bankDetails.ifsc, accountLast4: row.bankDetails.accountLast4 } : null;
  if (includes.includes("documents")) data.documents = row.documents.map(item => ({ id: String(item.documentId), type: item.type, mimeType: item.mimeType, bytes: item.bytes || null, expiresOn: item.expiresOn || null, uploadedAt: item.uploadedAt, verificationStatus: item.verificationStatus,
    downloadUrl: `/employees/${row._id}/documents/${item.documentId}` }));
  if (includes.includes("salary")) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: req.hrConfiguration.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const salary = await EmployeeSalaryStructure.findOne(hrFilter(req.hrActor, { employeeId: row._id, status: "approved", effectiveFrom: { $lte: today } })).select("revision effectiveFrom currency components").sort({ effectiveFrom: -1 }).maxTimeMS(5000);
    data.salaryStructure = salary ? { id: String(salary._id), revision: salary.revision, effectiveFrom: salary.effectiveFrom, currency: salary.currency, components: salary.components.map(line => line.toObject()), monthlyPayablePaise: salary.monthlyPayablePaise } : null;
  }
  return data;
}

export async function listEmployeeRecords(scope, { filter, page, limit, after }) {
  const match = hrFilter(scope, { ...filter, ...(after && { employeeCode: { $gt: after } }) });
  const rows = await Employee.find(match).select(BASIC_PROJECTION).sort({ employeeCode: 1 }).skip(after ? 0 : (page - 1) * limit).limit(limit + 1).maxTimeMS(5000).lean();
  const total = await Employee.countDocuments(hrFilter(scope, filter)).maxTimeMS(5000);
  const more = rows.length > limit, records = rows.slice(0, limit);
  return { employees: records.map(basicEmployee), pagination: { limit, page: after ? null : page, total, hasMore: more, next: more ? records.at(-1).employeeCode : null } };
}

export function employeeSummaryKey(req, filter, access) {
  return JSON.stringify(["employee-summary-shared-v2", req.hrActor.userId, req.user.role, req.user.permissionVersion || 0, access.permissionRevision || 0,
    createHash("sha256").update(req.get("Authorization") || req.cookies?.accessToken || "").digest("hex"),
    HR_PERMISSION_KEYS.filter(key => access.effectivePermissions[key] === true), filter], (_, value) => value instanceof RegExp ? { pattern: value.source, flags: value.flags } : value);
}
export async function employeeSummary(req, filter) {
  const access = await resolveRequestPermissions(req);
  const compute = async () => {
    const rows = await Employee.aggregate([{ $match: hrFilter(req.hrActor, filter) }, { $group: { _id: "$employmentStatus", count: { $sum: 1 } } }]).option({ maxTimeMS: 5000 });
    const counts = Object.fromEntries(Employee.schema.path("employmentStatus").enumValues.map(status => [status, 0]));
    for (const row of rows) if (Object.hasOwn(counts, row._id)) counts[row._id] = row.count;
    return JSON.stringify({ total: Object.values(counts).reduce((sum, value) => sum + value, 0), byStatus: counts });
  };
  const cache = getRedisReadCache();
  const result = cache ? await cache.readThrough(employeeSummaryKey(req, filter, access), compute, { maxAgeMs: 15000, topics: ["hr-employees:shared-v2"] }) : { value: await compute(), source: "bypass" };
  return { data: JSON.parse(result.value), cache: result.source };
}

function encryptBank(bank) {
  if (bank === null) return null;
  const secret = process.env.EXPENSE_ENC_KEY;
  if (!secret || secret.length < 32 || secret === "dev-only-expense-key-change-me") throw new ApiError(503, "Bank encryption is not configured");
  const key = createHmac("sha256", secret).update("mysawari:employee-bank:v1").digest(), iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv), ciphertext = Buffer.concat([cipher.update(bank.accountNumber, "utf8"), cipher.final()]);
  return { accountHolderName: bank.accountHolderName, bankName: bank.bankName, ifsc: bank.ifsc, accountLast4: bank.accountNumber.slice(-4),
    encryptedAccount: { algorithm: "aes-256-gcm", keyId: "employee-bank-v1", iv: iv.toString("base64"), authTag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") } };
}
export async function mutateEmployee(req, { fields = {}, kind, permissions, payload = fields, apply = null }) {
  markHrStage(req, "permission_check");
  await employeePermissions(req, permissions);
  const command = req.employeeCommand;
  const entityId = kind === "create" ? new mongoose.Types.ObjectId(createHash("sha256").update(JSON.stringify([req.hrActor.userId, command.commandNamespace, command.idempotencyKey])).digest("hex").slice(0, 24)) : employeeId(req.params.id);
  const changedFields = kind === "status" ? ["status"] : kind === "document" ? ["documents"] : ["profile", ...(Object.hasOwn(fields, "userId") ? ["userLink"] : []), ...(Object.hasOwn(fields, "employmentStatus") ? ["status"] : []), ...(fields.salaryDraft ? ["salaryStructure"] : [])];
  return executeHrOperation({ scope: req.hrActor, ...command, payload, requiredPermissions: permissions, onStage: stage => markHrStage(req, stage), ...(kind !== "create" && { target: { Model: Employee, id: entityId } }),
    audit: { action: `employee.${kind}`, entityType: "Employee", entityId, changedFields },
    execute: async ({ session, scope }) => {
      if (Object.hasOwn(fields, "userId") && fields.userId) {
        try { await requireActiveHrUser(scope, fields.userId, { session, lock: true }); }
        catch (error) { if (error.statusCode === 404) throw employeeValidationError({ userId: "Select an existing active dashboard user." }); throw error; }
      }
      const { salaryDraft, ...employeeFields } = fields;
      const persisted = { ...employeeFields, ...(Object.hasOwn(fields, "bankDetails") && { bankDetails: encryptBank(fields.bankDetails) }) };
      let row = kind === "create" ? new Employee({ createdBy: scope.userId, ...persisted, _id: entityId }) : await employeeRecord(scope, entityId, { session, select: "+dateOfBirth +currentAddress +permanentAddress +emergencyContact +bankDetails +documents +salaryStructure" });
      if (kind !== "create" && ["terminated", "resigned", "retired"].includes(row.employmentStatus) && fields.employmentStatus === "active" && fields.leavingDate !== null) throw employeeValidationError({ leavingDate: "Clear the leaving date explicitly when reactivating this employee." });
      Object.assign(row, persisted, { updatedBy: scope.userId });
      if (apply) await apply(row);
      markHrStage(req, "employee_save");
      await row.save({ session });
      const resources = [{ entityType: "Employee", entityId: row._id }];
      if (salaryDraft) {
        const filter = hrFilter(scope, { employeeId: row._id });
        const approved = await EmployeeSalaryStructure.findOne({ ...filter, status: "approved" }).sort({ revision: -1 }).session(session);
        if (salaryDraft.effectiveFrom < row.joiningDate || approved && salaryDraft.effectiveFrom <= approved.effectiveFrom) throw employeeValidationError({ "salaryDraft.effectiveFrom": "Salary draft must start on or after joining and after the latest approved revision." });
        const finalized = await mongoose.model("EmployeePayroll").exists({ ...filter, status: { $in: ["approved", "posted"] }, payrollPeriod: { $gte: salaryDraft.effectiveFrom.slice(0, 7) } }).session(session);
        if (finalized) throw new ApiError(409, "Salary draft cannot change a finalized payroll period");
        const latest = await EmployeeSalaryStructure.findOne(filter).sort({ revision: -1 }).session(session);
        const revision = (latest?.revision || 0) + 1;
        let draft = await EmployeeSalaryStructure.findOne({ ...filter, status: "draft" }).session(session);
        if (draft?.contractVersion === 2) throw new ApiError(409, "Edit this salary draft in the Salary Structure tab to preserve its configured components and policies");
        if (draft && String(draft.createdBy) !== scope.userId) throw new ApiError(409, "Only the author of the existing salary draft may revise it");
        draft ||= new EmployeeSalaryStructure({ employeeId: row._id, revision, supersedes: approved?._id, createdBy: scope.userId });
        Object.assign(draft, { effectiveFrom: salaryDraft.effectiveFrom, revisionReason: salaryDraft.revisionReason,
          components: [{ code: "BASIC", label: "Monthly salary", type: "earning", monthlyAmountPaise: salaryDraft.monthlyAmountPaise, proratable: true }], updatedBy: scope.userId });
        markHrStage(req, "salary_save");
        await draft.save({ session });
        resources.push({ entityType: "EmployeeSalaryStructure", entityId: draft._id });
      }
      return resources;
    } });
}
export async function existingEmployeeOperation(req) {
  return HrOperation.exists(hrFilter(req.hrActor, { actor: req.hrActor.userId, commandNamespace: req.employeeCommand.commandNamespace, idempotencyKey: req.employeeCommand.idempotencyKey }));
}
export async function employeeHistory(scope, id, query) {
  const target = await employeeRecord(scope, id);
  const filter = { entityType: "Employee", entityId: target._id };
  if (query.before) {
    const date = new Date(query.before.at);
    if (!Number.isFinite(date.getTime())) throw new ApiError(400, "Invalid employee history cursor");
    filter.$or = [{ createdAt: { $lt: date } }, { createdAt: date, _id: { $lt: employeeId(query.before.id) } }];
  }
  const rows = await Audit.find(hrFilter(scope, filter)).select("action actor changedFields previousVersion nextVersion createdAt").sort({ createdAt: -1, _id: -1 }).limit(query.limit + 1).maxTimeMS(5000).lean();
  const items = rows.slice(0, query.limit), last = items.at(-1);
  return { events: items.map(row => ({ id: String(row._id), action: row.action, actorId: String(row.actor), changedFields: row.changedFields, previousVersion: row.previousVersion, nextVersion: row.nextVersion, at: row.createdAt })),
    next: rows.length > query.limit ? { at: last.createdAt.toISOString(), id: String(last._id) } : null };
}
