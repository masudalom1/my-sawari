import mongoose from "mongoose";
import { hrModelOptions, userField, appendOnly } from "./hrSchema.js";
import { registerHrIndexes } from "../config/hrIndexes.js";

export const HR_AUDIT_FIELDS = Object.freeze(["status", "version", "userLink", "profile", "documents", "documentVerification", "attendance", "salaryStructure", "advance", "adjustment", "payment", "settings", "payroll"]);
const schema = new mongoose.Schema({
  actor: userField(),
  action: { type: String, required: true, match: /^[a-zA-Z][a-zA-Z0-9._-]{0,79}$/ },
  entityType: { type: String, required: true, match: /^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/ },
  entityId: { type: mongoose.Schema.Types.ObjectId, required: true },
  operationId: { type: mongoose.Schema.Types.ObjectId, ref: "HrOperation", required: true },
  changedFields: [{ type: String, enum: HR_AUDIT_FIELDS }],
  previousVersion: { type: Number, min: 0, validate: Number.isSafeInteger },
  nextVersion: { type: Number, min: 0, validate: Number.isSafeInteger },
}, hrModelOptions("employeeAuditLogs"));
// No arbitrary before/after payloads, notes, bank values or document contents.
appendOnly(schema, "Employee audit events");
registerHrIndexes(schema, "employeeAuditLogs");
export default mongoose.models.EmployeeAuditLog || mongoose.model("EmployeeAuditLog", schema);
