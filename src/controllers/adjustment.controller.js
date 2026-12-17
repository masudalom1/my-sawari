import mongoose from "mongoose";
import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import Adjustment from "../models/employeeAdjustment.model.js";
import { adjustmentRecord } from "../services/adjustment.service.js";
import { employeeId, expectedVersion, onlyKeys } from "../services/employeeContract.service.js";
import { executeHrOperation, readHrOperation, validateOperationIdentity, classifyHrOperationError } from "../services/hrOperation.service.js";
import { assertAdjustmentConstraints, assertEmployeeModelConstraints } from "../services/hrConstraints.service.js";
import { employeeAssetKey, fileDigest, prepareEmployeeFile, readEmployeeAsset, removeEmployeeAsset, uploadEmployeeAsset } from "../services/employeeAssets.service.js";
import { rentalTransactionCapability } from "../services/rentalTransactions.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";

export const admitAdjustmentEvidence = asyncHandler(async (req, _res, next) => {
  onlyKeys(req.query, []);
  const namespace = "adjustment.evidence", key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  const version = expectedVersion(req.get("If-Match")), row = await adjustmentRecord(req.hrActor, req.params.id, null, true), receipt = await readHrOperation(req.hrActor, namespace, key);
  if (receipt.status !== "applied" && (row.version !== version || row.contractVersion !== 2 || row.approvalStatus !== "pending" || String(row.createdBy) !== req.hrActor.userId || row.evidence)) throw new ApiError(409, "Only the author can attach evidence once to a current pending adjustment");
  await assertEmployeeModelConstraints(); await assertAdjustmentConstraints();
  if (!(await rentalTransactionCapability(mongoose.connection, "hrOperations")).available) throw new ApiError(503, "Evidence requires verified MongoDB transactions");
  req.adjustmentCommand = { namespace, key, version, employeeId: String(row.employeeId) }; next();
});
export const uploadAdjustmentEvidence = asyncHandler(async (req, res) => {
  let storageKey = null, committed = false, unknownCommit = false;
  try {
    onlyKeys(req.body, []);
    const file = await prepareEmployeeFile(req.file), digest = fileDigest(file.bytes), command = req.adjustmentCommand;
    const previous = await readHrOperation(req.hrActor, command.namespace, command.key);
    if (previous.status !== "applied") { storageKey = employeeAssetKey(command.employeeId, file.extension); await uploadEmployeeAsset(storageKey, file.bytes); }
    const operation = await executeHrOperation({ scope: req.hrActor, commandNamespace: command.namespace, idempotencyKey: command.key, expectedVersion: command.version, payload: { originalSha256: file.originalDigest, sha256: digest, bytes: file.bytes.length, mimeType: file.mimeType }, requiredPermissions: [P.payrollAdjustments.view, P.payrollAdjustments.create], target: { Model: Adjustment, id: employeeId(req.params.id) }, audit: { entityType: "EmployeeAdjustment", entityId: employeeId(req.params.id), action: command.namespace, changedFields: ["adjustment", "documents"] },
      execute: async ({ scope, session, resource }) => {
        const current = await adjustmentRecord(scope, resource._id, session, true);
        if (current.approvalStatus !== "pending" || String(current.createdBy) !== scope.userId || current.evidence || !storageKey) throw new ApiError(409, "Evidence requires a pending request owned by the author and no existing attachment");
        resource.evidence = { storageKey, mimeType: file.mimeType, bytes: file.bytes.length, sha256: digest, uploadedBy: scope.userId }; resource.updatedBy = scope.userId; await resource.save({ session });
        return [{ entityType: "EmployeeAdjustment", entityId: resource._id }];
      } });
    committed = true;
    if (operation.duplicate && storageKey) { await removeEmployeeAsset(storageKey); storageKey = null; }
    res.json({ success: true, data: { operation } });
  } catch (error) {
    unknownCommit = classifyHrOperationError(error) === "unknown_commit";
    if (unknownCommit) return res.status(503).json({ success: false, message: "Evidence result is unconfirmed. Check operation status before retrying." });
    throw error;
  } finally { if (storageKey && !committed && !unknownCommit) await removeEmployeeAsset(storageKey); req.releaseEmployeeUpload?.(); }
});
export const getAdjustmentEvidence = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const row = await adjustmentRecord(req.hrActor, req.params.id, null, true);
  if (!row.evidence) throw new ApiError(404, "Supporting evidence not found");
  const asset = row.evidence, bytes = await readEmployeeAsset(asset.storageKey, String(row.employeeId), asset.mimeType, asset.sha256);
  res.set({ "Cache-Control": "private, no-store", "Content-Type": asset.mimeType, "Content-Disposition": `attachment; filename="adjustment-evidence.${asset.mimeType === "application/pdf" ? "pdf" : "webp"}"`, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'" }).send(bytes);
});
