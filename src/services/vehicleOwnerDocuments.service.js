import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { inflateSync } from "node:zlib";
import ApiError from "../utils/ApiError.js";
import VehicleOwner from "../models/vehicleOwner.model.js";
import { OWNER_DOCUMENT_TYPES } from "../models/vehicleOwnerDocument.schema.js";
import { fileDigest, prepareEmployeeFile, readPrivateAsset, removeEmployeeAsset, uploadEmployeeAsset } from "./employeeAssets.service.js";

export const OWNER_DOCUMENT_LIMIT = 5 * 1024 * 1024;
export const OWNER_DOCUMENT_CONSENT = "owner-documents-v1";
const bad = message => new ApiError(400, message);
const hexId = value => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
const safeName = value => String(value || "document").split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f<>"']/g, "_").slice(0, 180);
const pathFor = (ownerId, document) => `/vehicle-owners/${ownerId}/documents/${document._id}`;
export const ownerDocumentDto = (document, ownerId) => ({ _id: String(document._id), documentType: document.documentType,
  documentName: document.documentName, fileName: document.fileName, mimeType: document.mimeType, fileSize: document.fileSize,
  uploadedAt: document.uploadedAt, updatedAt: document.updatedAt, url: pathFor(ownerId, document) });

export async function ownerDocumentRoot(record, scope, session = null) {
  const rootId = record.ownerProfileId || record.generatedFrom || record._id;
  const root = await VehicleOwner.findOne({ _id: rootId, ...scope.records }).select("+documents +documentCleanup +documentAudit").session(session);
  if (!root) throw new ApiError(404, "Owner document profile is unavailable.");
  return root;
}
function assertKey(key, rootId) {
  const prefix = `my-sawari/vehicle-owners/${rootId}/`;
  if (typeof key !== "string" || !key.startsWith(prefix) || !/^[a-f\d-]{36}\.(webp|pdf)$/.test(key.slice(prefix.length))) throw new ApiError(422, "Owner document storage reference is invalid.");
}
export async function readOwnerDocument(document, rootId) {
  assertKey(document.storageKey, rootId);
  try { return await readPrivateAsset(document.storageKey, document.mimeType, document.sha256); }
  catch { throw new ApiError(503, "Owner document could not be retrieved. Retry shortly."); }
}

// Reject active PDF features, including escaped names and compressed object
// streams. Documents are also served as attachments under a sandbox CSP.
function checkPassivePdf(bytes) {
  const inspect = value => {
    const normalized = value.toString("latin1").replace(/#([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (/\/(?:JavaScript|JS|Launch|OpenAction|AA|RichMedia|EmbeddedFiles|EmbeddedFile|XFA|AcroForm|Encrypt)\b/i.test(normalized)) throw bad("Use a static, unencrypted PDF without scripts, forms or embedded files.");
  };
  inspect(bytes);
  const raw = bytes.toString("latin1"); let match, total = bytes.length;
  const streams = /<<(.*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/gs;
  while ((match = streams.exec(raw))) {
    if (!/\/Filter/.test(match[1])) continue;
    // Image compression is not executable PDF syntax. Unknown filters and
    // filter chains are rejected instead of trusting a superficial signature.
    if (/\/Filter\s*\/(?:DCTDecode|JPXDecode|CCITTFaxDecode)\b/.test(match[1])) continue;
    if (!/\/Filter\s*\/FlateDecode\b/.test(match[1])) throw bad("This PDF uses unsupported encoding. Save a static PDF and retry.");
    let decoded;
    try { decoded = inflateSync(Buffer.from(match[2], "latin1"), { maxOutputLength: OWNER_DOCUMENT_LIMIT * 2 }); }
    catch { throw bad("This PDF cannot be safely inspected. Save a static PDF and retry."); }
    total += decoded.length;
    if (total > OWNER_DOCUMENT_LIMIT * 4) throw bad("This PDF expands beyond the safe document limit.");
    inspect(decoded);
  }
}

export function parseOwnerDocumentManifest(body, files = []) {
  if (body.documents === undefined) {
    if (files.length) throw bad("Document metadata is missing.");
    return null;
  }
  if (!Array.isArray(body.documents) || body.documents.length > 10) throw bad("Upload at most 10 owner documents.");
  const ids = new Set(), uploads = new Set(), types = new Set();
  const manifest = body.documents.map(item => {
    if (!item || typeof item !== "object" || Object.keys(item).some(key => !["_id", "documentType", "documentName", "uploadIndex"].includes(key))) throw bad("Invalid owner document metadata.");
    if (!OWNER_DOCUMENT_TYPES.includes(item.documentType) || typeof item.documentName !== "string" || !item.documentName.trim() || item.documentName.trim().length > 100) throw bad("Enter a document name of at most 100 characters.");
    if (item.documentType !== "other" && types.has(item.documentType)) throw bad("Only one file is allowed for each named document type.");
    types.add(item.documentType);
    if (item._id !== undefined) {
      if (!hexId(item._id) || ids.has(item._id) || item.uploadIndex !== undefined) throw bad("Invalid saved document selection.");
      ids.add(item._id);
    } else {
      if (!Number.isInteger(item.uploadIndex) || !files[item.uploadIndex] || uploads.has(item.uploadIndex)) throw bad("Select a file for each new document.");
      uploads.add(item.uploadIndex);
    }
    return { ...item, documentName: item.documentName.trim() };
  });
  if (uploads.size !== files.length) throw bad("A document upload is missing its metadata.");
  if (files.length && body.documentConsent !== OWNER_DOCUMENT_CONSENT) throw bad("Confirm the owner's consent before uploading documents.");
  return manifest;
}

export async function stageOwnerDocuments({ manifest, files, root, actor, staged, editBank = true }) {
  if (!manifest) return null;
  if (!editBank && manifest.some(item => item.documentType === "bank" && !item._id)) throw new ApiError(403, "Bank document changes require Edit bank details permission.");
  // A caller without bank-write permission cannot remove a document hidden
  // by the independent bank-read permission from their editable manifest.
  if (!editBank) manifest = [...manifest.filter(item => item.documentType !== "bank"), ...(root.documents || []).filter(document => document.documentType === "bank").map(document => ({ _id: String(document._id), documentType: document.documentType, documentName: document.documentName }))];
  if (manifest.length > 10) throw bad("Upload at most 10 owner documents.");
  const existing = new Map((root.documents || []).map(document => [String(document._id), document]));
  // Decode all files before uploading any bytes.
  const prepared = [];
  for (const file of files) {
    if (!file.buffer?.length || file.buffer.length > OWNER_DOCUMENT_LIMIT) throw bad("Documents must be no larger than 5 MB each.");
    if (file.mimetype === "application/pdf") checkPassivePdf(file.buffer);
    try { prepared.push(await prepareEmployeeFile(file)); }
    catch { throw bad("Document content is invalid. Use JPG, PNG, WEBP or a static PDF up to 5 MB."); }
  }
  const result = [];
  for (const item of manifest) {
    if (item._id) {
      const document = existing.get(item._id);
      if (!document || document.documentType !== item.documentType || document.documentName !== item.documentName) throw bad("A saved document changed. Reload the owner before saving.");
      result.push(document.toObject()); continue;
    }
    const file = prepared[item.uploadIndex], now = new Date();
    const storageKey = `my-sawari/vehicle-owners/${root._id}/${randomUUID()}.${file.extension}`;
    staged.push(storageKey); // A timed-out upload may still have reached storage.
    try { await uploadEmployeeAsset(storageKey, file.bytes); }
    catch { throw new ApiError(503, "Private owner document storage is unavailable. Your draft has been preserved."); }
    result.push({ _id: new mongoose.Types.ObjectId(), documentType: item.documentType, documentName: item.documentName,
      fileName: safeName(files[item.uploadIndex].originalname), storageKey, mimeType: file.mimeType, fileSize: file.bytes.length,
      sha256: fileDigest(file.bytes), uploadedAt: now, uploadedBy: actor,
      consent: { version: OWNER_DOCUMENT_CONSENT, recordedAt: now, recordedBy: actor } });
  }
  return result;
}
export function applyOwnerDocuments(root, documents, actor) {
  if (!documents) return;
  const previous = root.documents || [], now = new Date();
  const next = new Set(documents.map(document => String(document._id))), old = new Set(previous.map(document => String(document._id)));
  const removed = previous.filter(document => !next.has(String(document._id)));
  root.documentCleanup = [...(root.documentCleanup || []), ...removed.map(document => document.storageKey)];
  root.documentAudit = [...(root.documentAudit || []), ...removed.map(document => ({ action: "REMOVE", documentId: document._id, actor, at: now })),
    ...documents.filter(document => !old.has(String(document._id))).map(document => ({ action: "ADD", documentId: document._id, actor, at: now }))];
  root.documents = documents;
  root.updatedBy = actor;
}
export async function discardOwnerUploads(keys) {
  return Promise.all(keys.map(async key => ({ key, removed: await removeEmployeeAsset(key) })));
}
export async function cleanupOwnerDocuments(root) {
  // Persist the retry queue first; a failed remote delete is retried on the
  // next document access/save. Never delete a referenced or unconfirmed asset.
  const active = new Set((root.documents || []).map(document => document.storageKey));
  const pending = (root.documentCleanup || []).filter(key => !active.has(key));
  if (!pending.length) return;
  const removed = new Set();
  for (const key of pending) { assertKey(key, root._id); if (await removeEmployeeAsset(key)) removed.add(key); }
  if (removed.size) {
    root.documentCleanup = root.documentCleanup.filter(key => !removed.has(key));
    try { await root.save(); } catch { /* Committed owner data wins; retry later. */ }
  }
}
