import { createHash } from "node:crypto";
import mongoose from "mongoose";
import HrOperation from "../models/hrOperation.model.js";
import EmployeeAuditLog, { HR_AUDIT_FIELDS } from "../models/employeeAuditLog.model.js";
import RolePermission from "../models/rolePermission.model.js";
import { RBAC_PERMISSION_KEY_SET, normalizeStoredRolePermissionMap, resolvePermissionDecision } from "../config/rbacPermissions.js";
import { HR_PERMISSION_KEYS } from "../../shared/hrPermissions.mjs";
import { assertHrActor, resolveHrActor, hrFilter } from "./hrAccess.service.js";
import { assertHrConstraints } from "./hrConstraints.service.js";
import { rentalTransactionCapability } from "./rentalTransactions.js";
import ApiError from "../utils/ApiError.js";
import { withEmployeeWriteContext } from "./employeeWriteContext.js";
import { hrDuplicateKeyConflict } from "../utils/hrDuplicateKey.js";

const hrKeys = new Set(HR_PERMISSION_KEYS);
export function classifyHrOperationError(error) {
  if (error?.hasErrorLabel?.("UnknownTransactionCommitResult") || error?.errorLabels?.includes("UnknownTransactionCommitResult")) return "unknown_commit";
  if ([400, 422].includes(error?.statusCode)) return "validation";
  if ([401, 403].includes(error?.statusCode)) return "authorization";
  if (error?.statusCode === 404) return "not_found";
  if (error?.statusCode === 409 || error?.code === 11000) return "conflict";
  if (error?.statusCode === 503) return "capability";
  return "internal";
}
export function validateOperationIdentity(namespace, key) {
  if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,79}$/.test(namespace || "") || !/^[a-zA-Z0-9_-]{16,100}$/.test(key || "")) throw new ApiError(400, "Invalid HR operation identity");
}

export function hashHrPayload(payload, expectedVersion) {
  function canonical(value, depth = 0) {
    if (depth > 30) throw new ApiError(400, "Invalid HR command payload");
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
    if (value && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]));
    }
    throw new ApiError(400, "HR command payload must be JSON data");
  }
  const encoded = JSON.stringify(canonical({ payload, expectedVersion }));
  if (Buffer.byteLength(encoded) > 10240) throw new ApiError(400, "HR command payload is too large");
  return createHash("sha256").update(encoded).digest("hex");
}

async function checkPermissions(user, keys, session = null) {
  if (!Array.isArray(keys) || !keys.length || keys.some(key => !hrKeys.has(key) || !RBAC_PERMISSION_KEY_SET.has(key))) throw new TypeError("Explicit registered HR permissions are required");
  const policy = user.role === "SUPER_ADMIN" ? null : await RolePermission.findOne({ businessName: user.businessName, role: user.role }).session(session).lean();
  for (const key of keys) {
    if (!resolvePermissionDecision(normalizeStoredRolePermissionMap(policy?.permissions), user.permissionOverrides || {}, user.role, key).allowed) throw new ApiError(403, "You do not have permission to perform this HR action");
  }
}

const receipt = (operation, duplicate = false) => ({ status: "applied", duplicate, operationId: String(operation._id),
  completedAt: operation.completedAt, resources: operation.resources.map(resource => ({ entityType: resource.entityType, entityId: String(resource.entityId) })) });

function validateAudit(audit) {
  const allowed = ["action", "entityType", "entityId", "changedFields"];
  if (!audit || Object.keys(audit).some(key => !allowed.includes(key)) ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,79}$/.test(audit.action || "") ||
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/.test(audit.entityType || "") ||
      !mongoose.isObjectIdOrHexString(audit.entityId) || !Array.isArray(audit.changedFields) ||
      audit.changedFields.some(field => !HR_AUDIT_FIELDS.includes(field))) throw new TypeError("HR audit accepts only safe event metadata");
}

// Internal service, deliberately no public command/financial mutation endpoint.
// execute() is DB-only and may be repeated by MongoDB. No uploads/network work.
export async function executeHrOperation({ scope, commandNamespace, idempotencyKey, payload, expectedVersion, requiredPermissions, target = null, audit, execute, onStage = null }) {
  const stage = value => { try { onStage?.(value); } catch { /* Diagnostics cannot change a financial command outcome. */ } };
  stage("command_validation");
  assertHrActor(scope);
  validateOperationIdentity(commandNamespace, idempotencyKey);
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || !target && expectedVersion !== 0) throw new ApiError(400, "A valid expectedVersion is required");
  if (typeof execute !== "function") throw new TypeError("A transactional HR command is required");
  validateAudit(audit);
  if (target && (!target.Model?.schema?.path("version") || !mongoose.isObjectIdOrHexString(target.id))) throw new TypeError("A versioned HR target is required");
  const payloadHash = hashHrPayload({ payload, target: target ? { model: target.Model.modelName, id: String(target.id) } : null }, expectedVersion);
  stage("index_constraints");
  await assertHrConstraints();
  stage("transaction_capability");
  if (!(await rentalTransactionCapability(mongoose.connection, "hrOperations")).available) throw new ApiError(503, "HR writes require verified MongoDB transaction support");
  const identity = { actor: scope.userId, commandNamespace, idempotencyKey };
  const replay = operation => {
    if (String(operation.actor) !== scope.userId || operation.payloadHash !== payloadHash ||
        JSON.stringify([...operation.requiredPermissions].sort()) !== JSON.stringify([...requiredPermissions].sort())) throw new ApiError(409, "This HR operation identifier was already used with different details");
    return receipt(operation, true);
  };
  try {
    stage("transaction_starting");
    const result = await mongoose.connection.transaction(async session => {
      stage("actor_authorization");
      const fresh = await resolveHrActor(scope.userId, { session, lock: true });
      await checkPermissions(fresh.user, requiredPermissions, session);
      stage("receipt_lookup");
      const existing = await HrOperation.findOne(identity).select("+payloadHash").session(session);
      if (existing) return replay(existing);
      const operationId = new mongoose.Types.ObjectId();
      const { resources, nextVersion } = await withEmployeeWriteContext(session, { scope: fresh.scope, operationId, timezone: fresh.configuration.timezone }, async context => {
        let resource = null;
        if (target) {
          if (!target.Model?.schema?.path("version") || !mongoose.isObjectIdOrHexString(target.id)) throw new TypeError("A versioned HR target is required");
          const current = await target.Model.findOne(hrFilter(fresh.scope, { _id: target.id })).session(session);
          if (!current) throw new ApiError(404, "HR resource not found");
          context.reservingModel = target.Model.modelName;
          context.reservingFilter = hrFilter(fresh.scope, { _id: target.id, version: expectedVersion });
          try {
            resource = await target.Model.findOneAndUpdate(context.reservingFilter, { $inc: { version: 1 } }, { session, returnDocument: "after", runValidators: true }).select(target.Model.modelName === "EmployeePayroll" ? "+calculationInputs" : "");
          } finally { delete context.reservingModel; delete context.reservingFilter; }
          if (!resource) throw new ApiError(409, "HR resource changed; refresh before retrying");
        }
        const resources = await execute({ session, scope: fresh.scope, resource, operationId });
        if (context.payrollDraftRefresh?.size) {
          stage("draft_refresh");
          const { refreshChangedPayrollDrafts } = await import("./payrollCalculation.service.js");
          await refreshChangedPayrollDrafts(context);
        }
        const finalTarget = target ? await target.Model.findOne(hrFilter(fresh.scope, { _id: target.id })).select("version").session(session).lean() : null;
        return { resources, nextVersion: finalTarget?.version };
      });
      if (!Array.isArray(resources) || resources.length > 50 || resources.some(value =>
        Object.keys(value).some(key => !["entityType", "entityId"].includes(key)) || !/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/.test(value.entityType || "") || !mongoose.isObjectIdOrHexString(value.entityId))) throw new TypeError("HR commands return safe resource references only");
      stage("receipt_save");
      const [operation] = await HrOperation.create([{ ...identity, _id: operationId, payloadHash, actor: fresh.user._id,
        status: "applied", expectedVersion, requiredPermissions, resources, completedAt: new Date() }], { session });
      stage("audit_save");
      await EmployeeAuditLog.create([{ actor: fresh.user._id, ...audit, operationId,
        ...(target && { previousVersion: expectedVersion, nextVersion }) }], { session });
      stage("committing");
      return receipt(operation);
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
    stage("committed");
    return result;
  } catch (error) {
    if (error.code !== 11000) throw error;
    // Another instance can commit the same key. Never repeat a side effect.
    const fresh = await resolveHrActor(scope.userId);
    await checkPermissions(fresh.user, requiredPermissions);
    const existing = await HrOperation.findOne(identity).select("+payloadHash").read("primary").readConcern("majority");
    if (!existing) {
      throw hrDuplicateKeyConflict(error, commandNamespace);
    }
    const result = replay(existing);
    stage("committed");
    return result;
  }
}

export async function readHrOperation(scope, namespace, key) {
  assertHrActor(scope);
  validateOperationIdentity(namespace, key);
  const operation = await HrOperation.findOne(hrFilter(scope, { actor: scope.userId, commandNamespace: namespace, idempotencyKey: key }))
    .read("primary").readConcern("majority");
  if (!operation) return { status: "not_confirmed" }; // Absence is not proof that an in-flight commit failed.
  const fresh = await resolveHrActor(scope.userId);
  await checkPermissions(fresh.user, operation.requiredPermissions);
  return receipt(operation);
}
