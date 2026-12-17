import mongoose from "mongoose";
import { actorFields, approvalFields, bounded, currency, employeeOptions, guardEmployeeModel, integer, localDate, paise, ref, subOptions, text, timezone, validateApproval } from "./employeeSchema.js";
import { assertPayrollFinalizationConfiguration } from "../../shared/payrollConfiguration.mjs";

const policy = new mongoose.Schema({ required: { type: Boolean, required: true }, policyReference: text(120, true) }, subOptions);
export const payrollConfigurationSchema = new mongoose.Schema({
  policyVersion: { type: Number, enum: [2] },
  deductionPolicy: new mongoose.Schema({ companyConfirmed: { type: Boolean, required: true }, jurisdiction: text(200, true), legalReviewReference: text(120, true), wageBaseCodes: { type: [String], required: true }, maxTotalDeductionBps: integer(0, 5000), maxFineBps: integer(0, 300),
    rules: bounded(new mongoose.Schema({ code: { ...text(40, true), match: /^[A-Z][A-Z0-9_]{0,39}$/ }, kind: { type: String, enum: ["penalty", "deduction"], required: true }, label: text(100, true), legalBasis: text(500, true), authorizationReference: text(120, true), maxPerAdjustmentPaise: paise(true, 1), maxPerPeriodPaise: paise(true, 1) }, subOptions), 20) }, subOptions),
  advancePaymentModes: { type: [new mongoose.Schema({ code: { ...text(40, true), match: /^[a-z][a-z0-9_]{0,39}$/ }, label: text(80, true), reviewReference: text(120, true) }, subOptions)], default: undefined, validate: value => value.length <= 10 && new Set(value.map(item => item.code)).size === value.length },
  currency: currency(), timezone: timezone(), cycle: { type: String, enum: ["monthly"] },
  paymentDue: new mongoose.Schema({ dayOfMonth: integer(1, 31), monthOffset: integer(0, 1), nonWorkingDayRule: { type: String, enum: ["preceding_working_day", "calendar_day"], required: true } }, subOptions),
  salaryDivisor: new mongoose.Schema({ basis: { type: String, enum: ["calendar_days", "working_days", "fixed"], required: true }, days: integer(1, 31, false) }, subOptions),
  weeklyOff: { type: [Number], default: undefined, validate: v => v.length <= 7 && new Set(v).size === v.length && v.every(day => Number.isInteger(day) && day >= 0 && day <= 6) },
  paidLeave: new mongoose.Schema({ approvalRequired: { type: Boolean, required: true }, paidTypes: { type: [String], required: true, validate: v => v.length <= 50 && v.every(type => type.length > 0 && type.length <= 64) } }, subOptions),
  halfDay: new mongoose.Schema({ paidFractionBps: integer(0, 10000), remainingTreatment: { type: String, enum: ["unpaid", "approved_leave"], required: true } }, subOptions),
  unpaidAbsence: { type: String, enum: ["prorate_once"] }, joiningLeavingProration: { type: String, enum: ["inclusive_approved_dates"] },
  incentiveApproval: policy, lawfulDeductionApproval: policy,
  advanceRecoveryPriority: { type: String, enum: ["oldest_disbursement", "explicit_approved_priority"] },
  holidayCalendar: { type: [new mongoose.Schema({ date: localDate(), label: text(100, true) }, subOptions)], default: undefined },
  rounding: new mongoose.Schema({ mode: { type: String, enum: ["half_up", "half_even", "floor"], required: true }, incrementPaise: { type: Number, enum: [1, 100], required: true }, stage: { type: String, enum: ["segment_component"], required: true } }, subOptions),
  fixedDivisorMode: { type: String, enum: ["calendar_proration_then_loss_of_pay"] },
  advanceRecovery: new mongoose.Schema({ maxNetPayBps: integer(0, 10000), consentRequired: { type: Boolean, required: true }, insufficientPay: { type: String, enum: ["carry_forward"], required: true } }, subOptions),
  statutoryDeductions: new mongoose.Schema({ reviewStatus: { type: String, enum: ["approved"], required: true }, reviewReference: text(120, true), companyConfirmed: Boolean,
    obligations: { type: [new mongoose.Schema({ code: { type: String, enum: ["PF", "ESI", "PROFESSIONAL_TAX", "TDS", "OTHER"], required: true }, applicable: { type: Boolean, required: true } }, subOptions)], default: undefined },
    rules: bounded(new mongoose.Schema({ code: text(64, true), versionReference: text(120, true), method: { type: String, enum: ["fixed_monthly", "percentage_of_components", "external_reviewed"] }, amountPaise: paise(false), proratable: Boolean, rateBps: integer(0, 10000, false), baseCodes: { type: [String], default: undefined }, maximumPaise: paise(false) }, subOptions), 50) }, subOptions),
  approvalWorkflow: new mongoose.Schema({ separateApprover: { type: Boolean, required: true }, preventSelfApproval: { type: Boolean, required: true } }, subOptions),
}, subOptions);
const schema = new mongoose.Schema({
  ...actorFields(), revision: integer(1), effectiveFrom: localDate(), supersedes: ref("EmployeePayrollSettings"),
  configurationVersion: { type: Number, enum: [1, 2], required: true }, configuration: { type: payrollConfigurationSchema, required: true },
  status: { type: String, enum: ["draft", "approved", "rejected"], default: "draft", required: true }, changeReason: text(500, true), ...approvalFields(),
}, employeeOptions("employeePayrollSettings"));
schema.pre("validate", function () {
  validateApproval(this, this.status);
  if ((this.configurationVersion === 2) !== (this.configuration?.policyVersion === 2)) this.invalidate("configurationVersion", "Configuration version must match its policy contract");
  if (this.status === "approved") try { assertPayrollFinalizationConfiguration(this.configuration?.toObject()); } catch (error) { this.invalidate("configuration", error.message); }
});
guardEmployeeModel(schema, "employeePayrollSettings");
export default mongoose.models.EmployeePayrollSettings || mongoose.model("EmployeePayrollSettings", schema);
