import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import asyncHandler from "../utils/asyncHandler.js";
import ApiError from "../utils/ApiError.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import { basicEmployee, listingQuery, onlyKeys, readIncludes, writeFields, writePermissions } from "../services/employeeContract.service.js";
import { employeeCommand, employeeHistory, employeePermissions, employeeProfile, employeeRecord, employeeSummary, existingEmployeeOperation, listEmployeeRecords, mutateEmployee } from "../services/employee.service.js";
import { assertEmployeeModelConstraints } from "../services/hrConstraints.service.js";
import { classifyHrOperationError } from "../services/hrOperation.service.js";
import { rentalTransactionCapability } from "../services/rentalTransactions.js";
import { assertEmployeeAssetKey, employeeAssetKey, fileDigest, prepareEmployeeFile, readEmployeeAsset, removeEmployeeAsset, uploadEmployeeAsset } from "../services/employeeAssets.service.js";
import { isLocalDate } from "../models/employeeSchema.js";
import { markHrStage } from "../utils/hrDiagnostics.js";
import { employeeValidationError } from "../utils/employeeValidation.js";

export const getEmployees = asyncHandler(async (req, res) => { res.json({ success: true, data: await listEmployeeRecords(req.hrActor, listingQuery(req.query)) }); });
export const getEmployeeSummary = asyncHandler(async (req, res) => {
  const result = await employeeSummary(req, listingQuery(req.query, { summary: true }).filter);
  res.set("X-Employee-Cache", result.cache).json({ success: true, data: result.data });
});
export const getEmployee = asyncHandler(async (req, res) => {
  const data = await employeeProfile(req, req.params.id, readIncludes(req.query));
  res.set("ETag", `"${data.version}"`).json({ success: true, data: { employee: data } });
});
function jsonMutation(kind) {
  return asyncHandler(async (req, res) => {
    markHrStage(req, "request_validation");
    onlyKeys(req.query, []);
    req.employeeCommand = employeeCommand(req, `employee.${kind}`, { create: kind === "create" });
    const fields = writeFields(req.body, { create: kind === "create", status: kind === "status" });
    const receipt = await mutateEmployee(req, { fields, kind, permissions: writePermissions(fields, kind) });
    markHrStage(req, "response_read");
    const row = await employeeRecord(req.hrActor, receipt.resources.find(resource => resource.entityType === "Employee").entityId);
    markHrStage(req, "response_serialization");
    res.status(kind === "create" && !receipt.duplicate ? 201 : 200).set("ETag", `"${row.version}"`).json({ success: true, data: { employee: basicEmployee(row), operation: receipt } });
  });
}
export const createEmployee = jsonMutation("create");
export const updateEmployee = jsonMutation("update");
export const changeEmployeeStatus = jsonMutation("status");
export const getEmployeeHistory = asyncHandler(async (req, res) => {
  onlyKeys(req.query, ["limit", "before", "beforeId"]);
  if (Object.values(req.query).some(value => typeof value !== "string") || req.query.limit && (!/^[1-9]\d{0,2}$/.test(req.query.limit) || Number(req.query.limit) > 100) || Boolean(req.query.before) !== Boolean(req.query.beforeId)) throw new ApiError(400, "Invalid employee history query");
  res.json({ success: true, data: await employeeHistory(req.hrActor, req.params.id, { limit: Number(req.query.limit || 25), before: req.query.before ? { at: req.query.before, id: req.query.beforeId } : null }) });
});

export const admitEmployeeUpload = profile => asyncHandler(async (req, _res, next) => {
  onlyKeys(req.query, []);
  req.employeeCommand = employeeCommand(req, profile ? "employee.profileImage" : "employee.document");
  const row = await employeeRecord(req.hrActor, req.params.id);
  req.employeeId = String(row._id);
  if (!await existingEmployeeOperation(req) && row.version !== req.employeeCommand.expectedVersion) throw new ApiError(409, "Employee changed; refresh before retrying");
  await assertEmployeeModelConstraints();
  if (!(await rentalTransactionCapability(mongoose.connection, "hrOperations")).available) throw new ApiError(503, "Employee uploads require transaction support");
  next();
});
export const uploadEmployeeFile = profile => asyncHandler(async (req, res) => {
  let assetKey = null, previousProfile = null, uploaded = false, unknownCommit = false;
  try {
    onlyKeys(req.body, profile ? [] : ["type", "expiresOn"]);
    if (!profile) {
      if (typeof req.body.type === "string") req.body.type = req.body.type.trim();
      if (typeof req.body.expiresOn === "string") req.body.expiresOn = req.body.expiresOn.trim();
      if (typeof req.body.type !== "string" || !/^[a-z][a-z0-9_]{0,49}$/.test(req.body.type)) throw employeeValidationError({ documents: "Enter a document type using lowercase letters, numbers and underscores." });
      if (req.body.expiresOn != null && req.body.expiresOn !== "" && !isLocalDate(req.body.expiresOn)) throw employeeValidationError({ documents: "Enter a valid document expiry date in YYYY-MM-DD format." });
    }
    const file = await prepareEmployeeFile(req.file, { profile });
    const permissions = [profile ? P.employees.edit : P.employeeDocuments.create];
    await employeePermissions(req, permissions);
    const payload = { fileSha256: file.originalDigest, mimeType: file.mimeType, ...(!profile && { type: req.body.type, expiresOn: req.body.expiresOn || null }) };
    const apply = async row => {
      if (!uploaded) throw new ApiError(409, "Upload operation is awaiting confirmation");
      if (profile) { previousProfile = row.profileImage; row.profileImage = assetKey; }
      else row.documents.push({ documentId: new mongoose.Types.ObjectId(randomBytes(12)), type: req.body.type, storageKey: assetKey, mimeType: file.mimeType, bytes: file.bytes.length, sha256: fileDigest(file.bytes), uploadedAt: new Date(), uploadedBy: req.hrActor.userId, expiresOn: req.body.expiresOn || undefined, verificationStatus: "pending" });
    };
    const run = () => mutateEmployee(req, { kind: profile ? "profileImage" : "document", payload, permissions, apply });
    if (!await existingEmployeeOperation(req)) {
      assetKey = employeeAssetKey(req.employeeId, file.extension);
      await uploadEmployeeAsset(assetKey, file.bytes); uploaded = true;
    }
    let receipt;
    try { receipt = await run(); }
    catch (error) {
      unknownCommit = classifyHrOperationError(error) === "unknown_commit";
      if (unknownCommit) return res.status(503).json({ success: false, code: "EMPLOYEE_OPERATION_UNCONFIRMED", message: "Upload outcome is unconfirmed; check the HR operation status before retrying" });
      throw error;
    }
    if (receipt.duplicate && uploaded) await removeEmployeeAsset(assetKey);
    // A committed asset must survive response serialization/read failures.
    assetKey = null;
    if (profile && !receipt.duplicate && previousProfile) {
      try { assertEmployeeAssetKey(previousProfile, req.employeeId); await removeEmployeeAsset(previousProfile); }
      catch { /* Legacy assets require separate storage ownership review. */ }
    }
    res.status(receipt.duplicate ? 200 : 201).json({ success: true, data: { operation: receipt, employee: await employeeProfile(req, req.params.id) } });
  } catch (error) {
    if (assetKey && !unknownCommit) await removeEmployeeAsset(assetKey);
    throw error;
  } finally { req.releaseEmployeeUpload?.(); }
});
export const getEmployeeFile = profile => asyncHandler(async (req, res) => {
  onlyKeys(req.query, []);
  const row = await employeeRecord(req.hrActor, req.params.id, { select: "profileImage +documents" });
  const document = profile ? null : row.documents.find(item => String(item.documentId) === req.params.documentId);
  if (profile ? !row.profileImage : !document) throw new ApiError(404, "Employee file not found");
  const mimeType = profile ? "image/webp" : document.mimeType;
  const bytes = await readEmployeeAsset(profile ? row.profileImage : document.storageKey, String(row._id), mimeType, document?.sha256);
  res.set({ "Content-Type": mimeType, "Content-Disposition": `${profile ? "inline" : "attachment"}; filename="employee-${profile ? "profile.webp" : mimeType === "application/pdf" ? "document.pdf" : "document.webp"}"`, "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff" }).send(bytes);
});
