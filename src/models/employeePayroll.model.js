import mongoose from "mongoose";
import { approvalFields, bounded, code, currency, employeeFields, employeeOptions, exactSum, guardEmployeeModel, integer, localDate, paise, period, ref, subOptions, text, timezone, uniqueItems, validateApproval } from "./employeeSchema.js";
import { payrollConfigurationSchema } from "./employeePayrollSettings.model.js";
import { assertPayrollFinalizationConfiguration } from "../../shared/payrollConfiguration.mjs";
import { PAYROLL_ENGINE_VERSION } from "../../shared/payrollCalculation.mjs";
export { adjustmentSign, payrollAmounts } from "../../shared/payrollMoney.mjs";
import { payrollAmounts } from "../../shared/payrollMoney.mjs";

const salaryComponent = new mongoose.Schema({
  structureId: ref("EmployeeSalaryStructure", true), code: code(), label: text(100, true), type: { type: String, enum: ["earning", "deduction"], required: true },
  monthlyAmountPaise: paise(), amountPaise: integer(-Number.MAX_SAFE_INTEGER), proratable: { type: Boolean, required: true },
  segmentFrom: localDate(), segmentThrough: localDate(), divisorUnitsBps: integer(1, 310000), payableUnitsBps: integer(0, 310000),
}, subOptions);
const adjustment = new mongoose.Schema({ adjustmentId: ref("EmployeeAdjustment", true), code: code(), kind: { type: String, enum: ["incentive", "bonus", "reimbursement", "penalty", "deduction"], required: true }, amountPaise: paise(true, 1), reversal: Boolean }, subOptions);
const recovery = new mongoose.Schema({ advanceId: ref("EmployeeAdvance", true), amountPaise: paise(true, 1) }, subOptions);
const attendance = new mongoose.Schema({
  calendarDays: integer(28, 31), eligibleDays: integer(0, 31), presentDays: integer(0, 31), absentDays: integer(0, 31), halfDays: integer(0, 31),
  paidLeaveDays: integer(0, 31), unpaidLeaveDays: integer(0, 31), weeklyOffDays: integer(0, 31), holidayDays: integer(0, 31),
  payableUnitsBps: integer(0, 310000), workedMinutes: integer(0, 44640), overtimeMinutes: integer(0, 44640),
  notMarkedDays: integer(0, 31, false), pendingDays: integer(0, 31, false),
  days: bounded(new mongoose.Schema({ attendanceId: ref("EmployeeAttendance"), localDate: localDate(), version: integer(0, Number.MAX_SAFE_INTEGER, false), source: { type: String, enum: ["attendance", "calendar", "missing"] }, status: { type: String, enum: ["present", "absent", "half_day", "paid_leave", "unpaid_leave", "weekly_off", "holiday", "not_marked"] }, payableUnitsBps: integer(0, 10000, false) }, subOptions), 31),
}, subOptions);
const schema = new mongoose.Schema({
  ...employeeFields(), payrollPeriod: { ...period(), immutable: true }, currency: currency(), timezone: timezone(), dueDate: localDate(),
  status: { type: String, enum: ["draft", "approved", "posted", "voided"], default: "draft", required: true },
  workflowVersion: { type: Number, enum: [1] }, reviewState: { type: String, enum: ["draft", "pending_approval"] },
  submittedBy: ref("User"), submittedAt: Date, submittedSourceHash: { ...text(64), match: /^[a-f0-9]{64}$/ },
  reviewReturnReason: text(500),
  employeeSnapshot: { type: new mongoose.Schema({ employeeCode: text(40, true), fullName: text(150, true), role: text(100, true), department: text(100, true), joiningDate: localDate(), leavingDate: localDate(false), employmentType: { type: String, enum: ["full_time", "part_time", "contract", "temporary", "intern"], required: true } }, subOptions), required: true },
  settingsId: ref("EmployeePayrollSettings", true), settingsRevision: integer(1), configurationSnapshot: { type: payrollConfigurationSchema, required: true },
  calculationVersion: text(64, true), roundingRule: { type: String, enum: ["half_up_per_component_paise", "configured_segment_component"], required: true },
  calculationState: { type: String, enum: ["ready", "review_required"] }, calculationSourceReady: Boolean,
  calculationInputs: { type: mongoose.Schema.Types.Mixed, select: false }, sourceHash: { ...text(64), match: /^[a-f0-9]{64}$/ }, calculatedAt: Date,
  calculationErrors: { type: [String], default: undefined, validate: value => value.length <= 200 && value.every(message => message.length <= 1000) },
  calculationInvalidation: new mongoose.Schema({ reason: { type: String, enum: ["attendance_changed", "salary_changed", "settings_changed", "advance_changed", "adjustment_changed", "adjustment_advance_changed", "statutory_changed", "source_changed", "employee_changed"], required: true }, at: { type: Date, required: true }, operationId: ref("HrOperation", true) }, subOptions),
  attendanceSnapshot: { type: attendance, required: true }, salaryComponents: bounded(salaryComponent, 1550), adjustments: bounded(adjustment, 100), recoveries: bounded(recovery, 100),
  statutoryLines: { type: [new mongoose.Schema({ code: code(), amountPaise: paise(), method: { type: String, enum: ["fixed_monthly", "percentage_of_components", "external_reviewed"], required: true }, ruleVersionReference: text(120, true), assessmentId: ref("EmployeeStatutoryAssessment"), assessmentRevision: integer(1, Number.MAX_SAFE_INTEGER, false) }, subOptions)], default: undefined, validate: value => value.length <= 5 },
  ...approvalFields(), postedBy: ref("User"), postedAt: Date, voidedBy: ref("User"), voidedAt: Date, voidReason: text(500),
}, employeeOptions("employeePayrolls"));
schema.pre("validate", function () {
  const engine = this.calculationVersion === PAYROLL_ENGINE_VERSION;
  if (engine && (!this.calculationState || typeof this.calculationSourceReady !== "boolean" || !this.sourceHash || !this.calculationInputs || !this.calculatedAt)) this.invalidate("calculationState", "An authoritative engine calculation and source snapshot are required");
  validateApproval(this, this.status);
  if (this.workflowVersion === 1 && this.reviewState === "pending_approval" && (!this.submittedBy || !this.submittedAt || this.submittedSourceHash !== this.sourceHash)) this.invalidate("reviewState", "Submission requires the exact reviewed calculation and actor");
  if (this.dueDate < `${this.payrollPeriod}-01`) this.invalidate("dueDate", "Salary cannot be due before its payroll period");
  uniqueItems(this, "adjustments", this.adjustments.map(line => line.adjustmentId));
  uniqueItems(this, "recoveries", this.recoveries.map(line => line.advanceId));
  uniqueItems(this, "salaryComponents", this.salaryComponents.map(line => `${line.structureId}:${line.segmentFrom}:${line.code}`));
  const snapshot = this.attendanceSnapshot;
  if (snapshot) {
    uniqueItems(this, "attendanceSnapshot.days", snapshot.days.map(day => day.localDate));
    const total = ["presentDays", "absentDays", "halfDays", "paidLeaveDays", "unpaidLeaveDays", "weeklyOffDays", "holidayDays"].reduce((sum, key) => sum + snapshot[key], 0) + (engine ? snapshot.notMarkedDays || 0 : 0);
    const calendarDays = new Date(`${this.payrollPeriod}-01T00:00:00Z`); calendarDays.setUTCMonth(calendarDays.getUTCMonth() + 1, 0);
    if (snapshot.calendarDays !== calendarDays.getUTCDate() || total !== snapshot.eligibleDays || snapshot.eligibleDays > snapshot.calendarDays || snapshot.payableUnitsBps > snapshot.eligibleDays * 10000 || snapshot.overtimeMinutes > snapshot.workedMinutes) this.invalidate("attendanceSnapshot", "Attendance totals must reconcile with the payroll month");
    if (snapshot.days.some(day => !day.localDate.startsWith(`${this.payrollPeriod}-`))) this.invalidate("attendanceSnapshot.days", "Attendance evidence must belong to the payroll month");
    if (snapshot.days.some(day => (!engine || day.source === "attendance") && (!day.attendanceId || !Number.isSafeInteger(day.version)))) this.invalidate("attendanceSnapshot.days", "Attendance evidence requires its record and version");
  }
  for (const line of this.salaryComponents) {
    if (!line.segmentFrom?.startsWith(`${this.payrollPeriod}-`) || !line.segmentThrough?.startsWith(`${this.payrollPeriod}-`) || line.segmentThrough < line.segmentFrom) this.invalidate("salaryComponents", "Invalid salary segment");
  }
  try { if ((!engine || this.calculationState === "ready") && (payrollAmounts(this).netPayablePaise < 0 || this.salaryComponents.some(line => line.amountPaise < 0))) this.invalidate("salaryComponents", "Deductions and recoveries cannot exceed earnings"); }
  catch (error) { this.invalidate("salaryComponents", error.message); }
  if (["approved", "posted"].includes(this.status)) {
    if (engine && (this.calculationState !== "ready" || this.calculationInvalidation)) this.invalidate("calculationState", "A review-required or stale payroll cannot be finalized");
    if (!this.salaryComponents.length) this.invalidate("salaryComponents", "A finalized salary snapshot is required");
    try { assertPayrollFinalizationConfiguration(this.configurationSnapshot?.toObject()); } catch (error) { this.invalidate("configurationSnapshot", error.message); }
  }
  if (this.status === "posted" && (!this.postedBy || !this.postedAt)) this.invalidate("postedBy", "Posting metadata is required");
  if (this.status === "voided" && (!this.voidedBy || !this.voidedAt || !this.voidReason)) this.invalidate("voidReason", "Voiding metadata and reason are required");
});
for (const field of ["grossAmountPaise", "deductionAmountPaise", "netPayablePaise"]) schema.virtual(field).get(function () { return payrollAmounts(this)[field]; });
for (const field of ["paidAmountPaise", "outstandingBalancePaise", "overpaymentAmountPaise", "signedBalancePaise", "paymentStatus", "overdue", "settlementAsOf"]) schema.virtual(field).get(function () { return this.$locals.financialState?.[field]; });
guardEmployeeModel(schema, "employeePayrolls");
export default mongoose.models.EmployeePayroll || mongoose.model("EmployeePayroll", schema);
