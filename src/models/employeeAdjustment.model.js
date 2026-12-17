import mongoose from "mongoose";
import { approvalFields, approvalStatus, code, currency, employeeFields, employeeOptions, guardEmployeeModel, localDate, paise, period, ref, integer, subOptions, text, validateApproval } from "./employeeSchema.js";
import { ADJUSTMENT_TYPES, adjustmentEffect } from "../../shared/employeeAdjustments.mjs";

const schema = new mongoose.Schema({
  ...employeeFields(), payrollPeriod: period(), currency: currency(), code: code(),
  kind: { type: String, enum: ["incentive", "bonus", "reimbursement", "penalty", "deduction"], required: true },
  amountPaise: paise(true, 1), reason: text(500, true), policyReference: text(120, true), approvalStatus: approvalStatus(), ...approvalFields(),
  contractVersion: { type: Number, enum: [2] }, adjustmentType: { type: String, enum: Object.keys(ADJUSTMENT_TYPES) },
  adjustmentDate: localDate(false), description: text(2000), evidenceReference: text(500),
  entryType: { type: String, enum: ["standard", "reversal"] }, reversesAdjustmentId: ref("EmployeeAdjustment"),
  correctsPayrollId: { ...ref("EmployeePayroll"), immutable: true },
  createdByName: { ...text(150), immutable: true }, approvedByName: text(150),
  decisionReason: text(500), withdrawnBy: ref("User"), withdrawnByName: text(150), withdrawnAt: Date, withdrawalReference: text(120),
  incidentOn: localDate(false),
  deductionAuthorization: new mongoose.Schema({ policyCode: text(40, true), authorizationReference: text(120, true), employeeNoticeReference: text(120, true), employeeResponseReference: text(120, true), lawfulConfirmed: { type: Boolean, required: true } }, subOptions),
  evidence: { type: new mongoose.Schema({ storageKey: text(2048, true), mimeType: { type: String, enum: ["image/webp", "application/pdf"], required: true }, bytes: integer(1, 5 * 1024 * 1024), sha256: { ...text(64, true), match: /^[a-f0-9]{64}$/ }, uploadedBy: ref("User", true) }, subOptions), select: false },
}, employeeOptions("employeeAdjustments"));
schema.pre("validate", function () {
  validateApproval(this, this.approvalStatus);
  if (this.contractVersion !== 2) return;
  if (ADJUSTMENT_TYPES[this.adjustmentType] !== this.kind || this.code !== this.adjustmentType?.toUpperCase()) this.invalidate("adjustmentType", "Type and accounting kind must agree");
  if (!this.adjustmentDate || !this.evidenceReference || !this.entryType) this.invalidate("adjustmentDate", "Date, supporting evidence reference and entry type are required");
  if ((this.entryType === "reversal") !== Boolean(this.reversesAdjustmentId)) this.invalidate("reversesAdjustmentId", "Reversals must identify their original adjustment");
  if (adjustmentEffect(this) < 0 && (!this.deductionAuthorization?.lawfulConfirmed || this.kind === "penalty" && !this.incidentOn)) this.invalidate("deductionAuthorization", "Documented lawful authorization and any fine incident date are required");
  if (this.approvalStatus === "cancelled" && (!this.withdrawnBy || !this.withdrawnAt || !this.decisionReason || !this.withdrawalReference)) this.invalidate("withdrawnBy", "A controlled withdrawal requires actor, reason and authorization");
});
guardEmployeeModel(schema, "employeeAdjustments");
export default mongoose.models.EmployeeAdjustment || mongoose.model("EmployeeAdjustment", schema);
