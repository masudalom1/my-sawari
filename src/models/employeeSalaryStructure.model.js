import mongoose from "mongoose";
import { approvalFields, bounded, code, currency, employeeFields, employeeOptions, exactSum, guardEmployeeModel, integer, localDate, paise, ref, subOptions, text, uniqueItems, validateApproval } from "./employeeSchema.js";

const component = new mongoose.Schema({ code: code(), label: text(100, true), category: { type: String, enum: ["base", "allowance", "other_earning", "deduction"] }, type: { type: String, enum: ["earning", "deduction"], required: true }, monthlyAmountPaise: paise(), proratable: { type: Boolean, required: true } }, subOptions);
const schema = new mongoose.Schema({
  ...employeeFields(), revision: integer(1), effectiveFrom: localDate(), supersedes: ref("EmployeeSalaryStructure"), currency: currency(),
  contractVersion: { type: Number, enum: [2] },
  paymentCycle: { type: String, enum: ["company", "monthly"] },
  paymentDue: new mongoose.Schema({ dayOfMonth: integer(1, 31), monthOffset: integer(0, 1), nonWorkingDayRule: { type: String, enum: ["preceding_working_day", "calendar_day"], required: true } }, subOptions),
  overtimeEligible: Boolean,
  applicableStatutoryCodes: { type: [String], default: undefined, validate: value => value.length <= 5 && new Set(value).size === value.length && value.every(code => ["PF", "ESI", "PROFESSIONAL_TAX", "TDS", "OTHER"].includes(code)) },
  components: bounded(component, 50), status: { type: String, enum: ["draft", "approved", "rejected"], default: "draft", required: true },
  revisionReason: text(500, true), ...approvalFields(),
}, employeeOptions("employeeSalaryStructures"));
schema.pre("validate", function () {
  validateApproval(this, this.status);
  if (this.contractVersion === 2) {
    if (!this.paymentCycle || this.paymentCycle === "monthly" && !this.paymentDue || this.paymentCycle === "company" && this.paymentDue) this.invalidate("paymentCycle", "Choose company terms or a complete monthly payment schedule");
    if (typeof this.overtimeEligible !== "boolean" || !Array.isArray(this.applicableStatutoryCodes)) this.invalidate("overtimeEligible", "Explicit overtime eligibility and statutory applicability are required");
    if (this.components.filter(line => line.category === "base").length !== 1 || this.components.some(line => !line.category || (line.category === "deduction") !== (line.type === "deduction"))) this.invalidate("components", "Define one base salary and categorize every component");
    if (this.components.some(line => ["PF", "ESI", "PROFESSIONAL_TAX", "TDS", "OTHER"].includes(line.code))) this.invalidate("components", "Statutory amounts must use confirmed company rules");
  }
  uniqueItems(this, "components", this.components.map(item => item.code));
  try {
    if (!this.components.length || exactSum(this.components.map(item => item.type === "earning" ? item.monthlyAmountPaise : -item.monthlyAmountPaise)) < 0) this.invalidate("components", "Salary components must define a nonnegative monthly salary");
  } catch (error) { this.invalidate("components", error.message); }
});
schema.virtual("monthlyPayablePaise").get(function () { return exactSum(this.components.map(item => item.type === "earning" ? item.monthlyAmountPaise : -item.monthlyAmountPaise)); });
guardEmployeeModel(schema, "employeeSalaryStructures");
export default mongoose.models.EmployeeSalaryStructure || mongoose.model("EmployeeSalaryStructure", schema);
