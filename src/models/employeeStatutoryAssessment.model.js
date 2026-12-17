import mongoose from "mongoose";
import { employeeFields, employeeOptions, period, paise, integer, ref, text, approvalFields, validateApproval, guardEmployeeModel } from "./employeeSchema.js";
import { STATUTORY_CODES } from "../../shared/payrollConfiguration.mjs";
const schema = new mongoose.Schema({
  ...employeeFields(), payrollPeriod: period(), code: { type: String, enum: STATUTORY_CODES, required: true }, revision: integer(1), supersedes: ref("EmployeeStatutoryAssessment"),
  settingsId: ref("EmployeePayrollSettings", true), ruleVersionReference: text(120, true), amountPaise: paise(), reason: text(500, true), evidenceReference: text(500, true),
  status: { type: String, enum: ["draft", "approved", "rejected"], required: true, default: "draft" }, ...approvalFields(),
}, employeeOptions("employeeStatutoryAssessments"));
schema.pre("validate", function () { validateApproval(this, this.status); });
guardEmployeeModel(schema, "employeeStatutoryAssessments");
export default mongoose.models.EmployeeStatutoryAssessment || mongoose.model("EmployeeStatutoryAssessment", schema);
