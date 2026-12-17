import mongoose from "mongoose";
import { approvalFields, approvalStatus, currency, employeeFields, employeeOptions, guardEmployeeModel, integer, localDate, paise, period, ref, subOptions, text, validateApproval } from "./employeeSchema.js";

const schema = new mongoose.Schema({
  ...employeeFields(), currency: currency(), requestedAmountPaise: paise(true, 1), approvedAmountPaise: paise(false, 1),
  requestedOn: localDate(), recoveryStartsOn: localDate(false), scheduledRecoveryPaise: paise(false, 1), reason: text(500, true),
  approvalStatus: approvalStatus(), ...approvalFields(),
  contractVersion: { type: Number, enum: [2] },
  preferredPaymentMode: { type: String, enum: ["cash", "upi", "bank_transfer", "other"] }, preferredOtherModeCode: text(40),
  recoveryStartPeriod: period(false), recoveryType: { type: String, enum: ["one_time", "installment", "direct_only"] }, recoveryPriority: integer(1, 99999, false),
  recoveryConsent: new mongoose.Schema({ confirmed: { type: Boolean, required: true }, reference: text(120, true) }, subOptions), remarks: text(500),
  decisionReason: text(500), cancelledBy: ref("User"), cancelledAt: Date,
  requestedByName: { ...text(150), immutable: true }, approvedByName: text(150), cancelledByName: text(150),
}, employeeOptions("employeeAdvances"));
schema.pre("validate", function () {
  validateApproval(this, this.approvalStatus);
  if (this.contractVersion === 2) {
    if (!this.recoveryType || !this.preferredPaymentMode || !this.recoveryPriority) this.invalidate("recoveryType", "Explicit payment and recovery terms are required");
    if (this.recoveryStartsOn) this.invalidate("recoveryStartsOn", "Use the recovery start month for reviewed advances");
    if (this.recoveryType !== "direct_only" && (!this.recoveryStartPeriod || this.recoveryStartPeriod < this.requestedOn?.slice(0, 7) || this.recoveryConsent?.confirmed !== true || !this.recoveryConsent.reference)) this.invalidate("recoveryStartPeriod", "Salary recovery requires a valid start month and confirmed employee consent");
    if (this.recoveryType === "installment" ? !this.scheduledRecoveryPaise : this.scheduledRecoveryPaise != null) this.invalidate("scheduledRecoveryPaise", "Only installment recoveries have a monthly installment amount");
    if (this.scheduledRecoveryPaise > this.requestedAmountPaise) this.invalidate("scheduledRecoveryPaise", "Installment exceeds the request");
    if (this.preferredPaymentMode === "other" && !this.preferredOtherModeCode) this.invalidate("preferredOtherModeCode", "Select a company-approved payment mode");
    if (this.approvalStatus === "cancelled" && (!this.cancelledAt || !this.cancelledBy || !this.decisionReason)) this.invalidate("cancelledBy", "Cancellation evidence is required");
  }
  if (this.approvalStatus === "approved" && !this.approvedAmountPaise) this.invalidate("approvedAmountPaise", "An approved advance amount is required");
  if (this.approvedAmountPaise > this.requestedAmountPaise) this.invalidate("approvedAmountPaise", "Approved amount cannot exceed the request");
  if (this.scheduledRecoveryPaise > this.approvedAmountPaise) this.invalidate("scheduledRecoveryPaise", "Recovery installment cannot exceed approval");
  if (this.recoveryStartsOn && this.recoveryStartsOn < this.requestedOn) this.invalidate("recoveryStartsOn", "Recovery cannot start before the request");
});
// Loaded by loadEmployeeFinancialState(), never persisted as competing totals.
for (const field of ["disbursedAmountPaise", "recoveredAmountPaise", "remainingAmountPaise", "reservedAmountPaise", "settlementAsOf"]) schema.virtual(field).get(function () { return this.$locals.financialState?.[field]; });
guardEmployeeModel(schema, "employeeAdvances");
export default mongoose.models.EmployeeAdvance || mongoose.model("EmployeeAdvance", schema);
