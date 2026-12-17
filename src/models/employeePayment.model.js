import mongoose from "mongoose";
import { currency, employeeFields, employeeOptions, guardEmployeeModel, integer, paise, ref, subOptions, text } from "./employeeSchema.js";

const schema = new mongoose.Schema({
  ...employeeFields(), operationId: ref("HrOperation", true), currency: currency(), amountPaise: paise(true, 1),
  kind: { type: String, enum: ["salary", "advance_disbursement", "advance_repayment"], required: true },
  payrollId: ref("EmployeePayroll"), advanceId: ref("EmployeeAdvance"), reversesPaymentId: ref("EmployeePayment"),
  paidAt: { type: Date, required: true }, method: { type: String, enum: ["cash", "bank_transfer", "upi", "cheque", "other"], required: true },
  contractVersion: { type: Number, enum: [2] }, remarks: text(500), paidByName: text(150),
  otherMethod: new mongoose.Schema({ settingsId: ref("EmployeePayrollSettings", true), code: text(40, true), label: text(80, true), reviewReference: text(120, true) }, subOptions),
  proof: { type: new mongoose.Schema({ storageKey: text(240, true), mimeType: { type: String, enum: ["application/pdf", "image/webp"], required: true }, bytes: integer(1, 5242880), sha256: { type: String, match: /^[a-f0-9]{64}$/, required: true }, uploadedBy: ref("User", true) }, subOptions), select: false },
  // Reference to one confirmed movement in an existing finance system or a
  // reviewed manual voucher. No booking payment, wallet or expense is created.
  cashMovement: { type: new mongoose.Schema({ source: { type: String, enum: ["manual_voucher", "expense", "wallet_transaction", "bank_provider"], required: true }, reference: text(160, true) }, subOptions), required: true },
  confirmedBy: ref("User", true), confirmedAt: { type: Date, required: true }, reviewReference: text(120, true),
}, employeeOptions("employeePayments"));
schema.pre("validate", function () {
  if (this.kind === "salary" ? !this.payrollId || this.advanceId : !this.advanceId || this.payrollId) this.invalidate("kind", "Payment must reference exactly one matching payroll or advance");
  if (String(this.reversesPaymentId) === String(this._id)) this.invalidate("reversesPaymentId", "A payment cannot reverse itself");
  if (this.contractVersion === 2 && ((this.method === "other") !== Boolean(this.otherMethod) || this.method === "cheque")) this.invalidate("method", "Use a reviewed company mode for other payment methods");
});
guardEmployeeModel(schema, "employeePayments");
export default mongoose.models.EmployeePayment || mongoose.model("EmployeePayment", schema);
