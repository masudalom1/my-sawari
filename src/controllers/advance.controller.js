import mongoose from "mongoose";
import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { advanceRecord, approvedOtherMode, PAYMENT_PERMISSIONS } from "../services/advance.service.js";
import { advancePaymentFields } from "../services/advanceContract.service.js";
import { employeeId, expectedVersion, onlyKeys } from "../services/employeeContract.service.js";
import { executeHrOperation, readHrOperation, validateOperationIdentity, classifyHrOperationError } from "../services/hrOperation.service.js";
import { assertAdvanceConstraints, assertEmployeeModelConstraints } from "../services/hrConstraints.service.js";
import { hrFilter } from "../services/hrAccess.service.js";
import { attendanceClock } from "../services/attendanceContract.service.js";
import { employeeAssetKey, fileDigest, prepareEmployeeFile, readEmployeeAsset, removeEmployeeAsset, uploadEmployeeAsset } from "../services/employeeAssets.service.js";
import Payment from "../models/employeePayment.model.js";
import Advance from "../models/employeeAdvance.model.js";
import { rentalTransactionCapability } from "../services/rentalTransactions.js";

export const admitAdvancePayment = asyncHandler(async (req, _res, next) => {
  onlyKeys(req.query, []);
  const namespace = `advance.${req.advancePaymentAction}`, key = req.get("Idempotency-Key"); validateOperationIdentity(namespace, key);
  req.advanceCommand = { namespace, key, version: expectedVersion(req.get("If-Match")) };
  const row = await advanceRecord(req.hrActor, req.params.id);
  req.advanceEmployeeId = String(row.employeeId);
  const receipt = await readHrOperation(req.hrActor, namespace, key);
  if (receipt.status !== "applied" && (row.version !== req.advanceCommand.version || row.approvalStatus !== "approved")) throw new ApiError(409, "Refresh the approved advance before recording payment");
  await assertEmployeeModelConstraints(); await assertAdvanceConstraints();
  if (!(await rentalTransactionCapability(mongoose.connection, "hrOperations")).available) throw new ApiError(503, "Advance payments require verified transaction support");
  next();
});
export const recordAdvancePayment = asyncHandler(async (req, res) => {
  let storageKey = null, committed = false, unknownCommit = false;
  try {
    let body = req.body;
    if (req.is("multipart/form-data")) { onlyKeys(body, ["data"]); try { body = JSON.parse(body.data); } catch { throw new ApiError(400, "Invalid payment details"); } }
    const fields = advancePaymentFields(body, req.hrConfiguration.timezone), command = req.advanceCommand;
    const file = req.file ? await prepareEmployeeFile(req.file) : null, digest = file ? fileDigest(file.bytes) : null;
    const payload = { ...fields, proof: file ? { originalSha256: file.originalDigest, sha256: digest, bytes: file.bytes.length, mimeType: file.mimeType } : null };
    const previous = await readHrOperation(req.hrActor, command.namespace, command.key);
    if (file && previous.status !== "applied") { storageKey = employeeAssetKey(req.advanceEmployeeId, file.extension); await uploadEmployeeAsset(storageKey, file.bytes); }
    const receipt = await executeHrOperation({ scope: req.hrActor, commandNamespace: command.namespace, idempotencyKey: command.key, expectedVersion: command.version, payload, requiredPermissions: PAYMENT_PERMISSIONS,
      target: { Model: Advance, id: employeeId(req.params.id) }, audit: { entityType: "EmployeeAdvance", entityId: employeeId(req.params.id), action: command.namespace, changedFields: ["advance", "payment"] },
      execute: async ({ resource, scope, session, operationId }) => {
        if (file && !storageKey) throw new ApiError(409, "The proof upload outcome requires reconciliation");
        const otherMethod = fields.method === "other" ? await approvedOtherMode(scope, fields.otherModeCode, fields.paidOn, session) : undefined;
        const payment = new Payment({ employeeId: resource.employeeId, advanceId: resource._id, contractVersion: 2, createdBy: scope.userId, updatedBy: scope.userId, operationId,
          kind: req.advancePaymentAction === "disburse" ? "advance_disbursement" : "advance_repayment", amountPaise: fields.amountPaise, paidAt: attendanceClock(fields.paidOn, "00:00", req.hrConfiguration.timezone), method: fields.method, otherMethod,
          cashMovement: { source: "manual_voucher", reference: fields.transactionReference }, confirmedBy: scope.userId, paidByName: req.user.fullName, confirmedAt: new Date(), reviewReference: fields.reviewReference, remarks: fields.remarks,
          ...(file && { proof: { storageKey, mimeType: file.mimeType, sha256: digest, bytes: file.bytes.length, uploadedBy: scope.userId } }) });
        await payment.save({ session }); return [{ entityType: "EmployeeAdvance", entityId: resource._id }, { entityType: "EmployeePayment", entityId: payment._id }];
      } });
    committed = true;
    if (receipt.duplicate && storageKey) { await removeEmployeeAsset(storageKey); storageKey = null; }
    res.json({ success: true, data: { operation: receipt } });
  } catch (error) {
    unknownCommit = classifyHrOperationError(error) === "unknown_commit";
    if (unknownCommit) return res.status(503).json({ success: false, message: "Payment result is unconfirmed. Check operation status before retrying." });
    throw error;
  } finally { if (storageKey && !committed && !unknownCommit) await removeEmployeeAsset(storageKey); req.releaseEmployeeUpload?.(); }
});
export const getAdvanceProof = asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const advance = await advanceRecord(req.hrActor, req.params.id);
  const payment = await Payment.findOne(hrFilter(req.hrActor, { _id: employeeId(req.params.paymentId), advanceId: advance._id, employeeId: advance.employeeId })).select("+proof").maxTimeMS(5000);
  if (!payment?.proof) throw new ApiError(404, "Payment proof not found");
  const proof = payment.proof, bytes = await readEmployeeAsset(proof.storageKey, String(advance.employeeId), proof.mimeType, proof.sha256);
  res.set({ "Cache-Control": "private, no-store", "Content-Type": proof.mimeType, "Content-Disposition": `attachment; filename="advance-proof.${proof.mimeType === "application/pdf" ? "pdf" : "webp"}"`, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'" }).send(bytes);
});
