import mongoose from "mongoose";
import { hrModelOptions, userField, appendOnly } from "./hrSchema.js";
import { registerHrIndexes } from "../config/hrIndexes.js";

const schema = new mongoose.Schema({
  commandNamespace: { type: String, required: true, match: /^[a-zA-Z][a-zA-Z0-9._-]{0,79}$/ },
  idempotencyKey: { type: String, required: true, match: /^[a-zA-Z0-9_-]{16,100}$/ },
  payloadHash: { type: String, required: true, match: /^[a-f0-9]{64}$/, select: false },
  actor: { ...userField(), immutable: true },
  status: { type: String, enum: ["applied"], required: true },
  expectedVersion: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  requiredPermissions: { type: [String], required: true },
  resources: [{ _id: false, entityType: { type: String, required: true, maxlength: 50 }, entityId: { type: mongoose.Schema.Types.ObjectId, required: true } }],
  completedAt: { type: Date, required: true },
  errorClassification: { type: String, enum: [null, "validation", "authorization", "not_found", "conflict", "capability", "unknown_commit", "internal"], default: null },
}, hrModelOptions("hrOperations"));
appendOnly(schema, "HR operation receipts");
registerHrIndexes(schema, "hrOperations");
export default mongoose.models.HrOperation || mongoose.model("HrOperation", schema);
