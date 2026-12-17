import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import * as models from "../src/models/employeeModels.js";
import { exactSum, isLocalDate } from "../src/models/employeeSchema.js";
import { HR_ALL_INDEXES, HR_EMPLOYEE_INDEXES, planHrIndexes } from "../src/config/hrIndexes.js";
import HrOperation from "../src/models/hrOperation.model.js";
import { HR_AUDIT_FIELDS } from "../src/models/employeeAuditLog.model.js";

const oid = () => new mongoose.Types.ObjectId();
const base = () => ({ employeeId: oid(), createdBy: oid(), updatedBy: oid() });
export const reviewedConfiguration = () => ({ currency: "INR", timezone: "Asia/Kolkata", cycle: "monthly", paymentDue: { dayOfMonth: 5, monthOffset: 1, nonWorkingDayRule: "calendar_day" }, salaryDivisor: { basis: "calendar_days" }, weeklyOff: [0], paidLeave: { approvalRequired: true, paidTypes: [] }, halfDay: { paidFractionBps: 5000, remainingTreatment: "unpaid" }, unpaidAbsence: "prorate_once", joiningLeavingProration: "inclusive_approved_dates", incentiveApproval: { required: true, policyReference: "test-policy" }, lawfulDeductionApproval: { required: true, policyReference: "test-policy" }, advanceRecoveryPriority: "oldest_disbursement", statutoryDeductions: { reviewStatus: "approved", reviewReference: "test-reviewed", rules: [] }, approvalWorkflow: { separateApprover: true, preventSelfApproval: true } });
export const payrollFixture = () => ({ payrollPeriod: "2026-11", currency: "INR", timezone: "Asia/Kolkata", dueDate: "2026-12-05", employeeSnapshot: { employeeCode: "E001", fullName: "Test Employee", role: "Driver", department: "Operations", joiningDate: "2026-11-30", employmentType: "full_time" }, settingsId: oid(), settingsRevision: 1, configurationSnapshot: reviewedConfiguration(), calculationVersion: "fixture-v1", roundingRule: "half_up_per_component_paise", attendanceSnapshot: { calendarDays: 30, eligibleDays: 1, presentDays: 1, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, payableUnitsBps: 10000, workedMinutes: 0, overtimeMinutes: 0, days: [] }, salaryComponents: [{ structureId: oid(), code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 300000, amountPaise: 10000, proratable: true, segmentFrom: "2026-11-30", segmentThrough: "2026-11-30", divisorUnitsBps: 300000, payableUnitsBps: 10000 }] });

test("eleven shared models register declared indexes without automatic DDL", () => {
  assert.equal(Object.keys(models).length, 11);
  for (const Model of Object.values(models)) {
    assert.equal(Model.schema.options.autoCreate, false); assert.equal(Model.schema.options.autoIndex, false);
    assert.equal(Model.schema.options.strict, "throw"); assert.equal(Model.schema.path("company"), undefined);
    const required = HR_ALL_INDEXES.filter(index => index.collection === Model.collection.name);
    for (const { key, collection, ...options } of required) assert.ok(Model.schema.indexes().some(([actual, opts]) => JSON.stringify(actual) === JSON.stringify(key) && opts.name === options.name));
  }
  assert.ok(planHrIndexes({}, HR_ALL_INDEXES).length > planHrIndexes().length);
  assert.ok(HR_EMPLOYEE_INDEXES.some(index => index.name === "hr_shared_attendance_day_unique" && index.unique));
  assert.ok(HR_EMPLOYEE_INDEXES.some(index => index.name === "hr_shared_payroll_month_unique" && index.unique));
});

test("money and calendar values reject fractions, overflow and nonexistent dates", async () => {
  for (const Model of Object.values(models)) await assert.rejects(new Model().validate(), error => error.name === "ValidationError");
  assert.equal(exactSum([Number.MAX_SAFE_INTEGER, -1]), Number.MAX_SAFE_INTEGER - 1);
  assert.throws(() => exactSum([Number.MAX_SAFE_INTEGER, 1]), /safe integer/);
  assert.throws(() => exactSum([0.1]), /integer paise/);
  assert.equal(isLocalDate("2024-02-29"), true); assert.equal(isLocalDate("2026-02-29"), false);
  for (const value of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(new models.EmployeeAdvance({ ...base(), requestedAmountPaise: value, requestedOn: "2026-11-30", reason: "Test" }).validate(), /requestedAmountPaise/);
  }
  await assert.rejects(new models.EmployeeAttendance({ ...base(), localDate: "2026-02-30", status: "present", source: "manual" }).validate(), /localDate/);
});

test("all HR schemas reject new ownership fields while hydrating historical records unchanged", () => {
  for (const Model of [...Object.values(models), HrOperation]) {
    for (const field of ["company", "companyId", "companyScope", "companyBinding", "companyUserBinding", "verifiedCompany"]) {
      assert.equal(Model.schema.path(field), undefined, `${Model.modelName}.${field}`);
      assert.throws(() => new Model({ [field]: oid() }), error => error.name === "StrictModeError");
    }
    const historicalTag = oid(), row = Model.hydrate({ _id: oid(), company: historicalTag });
    assert.equal(String(row.toObject({ virtuals: false }).company), String(historicalTag));
    assert.equal(row.isModified("company"), false);
  }
  assert.equal(HR_AUDIT_FIELDS.includes("companyBinding"), false);
});

test("snapshots reconcile amounts and attendance; incomplete settings cannot be approved", async () => {
  const payroll = new models.EmployeePayroll({ ...base(), ...payrollFixture(), adjustments: [{ adjustmentId: oid(), code: "BONUS", kind: "bonus", amountPaise: 1000 }], recoveries: [{ advanceId: oid(), amountPaise: 2000 }] });
  await payroll.validate(); assert.equal(payroll.netPayablePaise, 9000); assert.equal(payroll.grossAmountPaise, 11000);
  assert.equal(payroll.outstandingBalancePaise, undefined); assert.equal(payroll.paymentStatus, undefined);
  assert.equal(models.EmployeePayroll.schema.path("netPayablePaise"), undefined);
  assert.equal(models.EmployeeAdvance.schema.path("remainingAmountPaise"), undefined);
  payroll.attendanceSnapshot.presentDays = 2; await assert.rejects(payroll.validate(), /Attendance totals/);
  const creator = oid(), approver = oid();
  await assert.rejects(new models.EmployeePayrollSettings({ createdBy: creator, updatedBy: approver, revision: 1, effectiveFrom: "2026-11-01", configurationVersion: 1, configuration: { currency: "INR", timezone: "Asia/Kolkata" }, status: "approved", changeReason: "Test", approvedBy: approver, approvedAt: new Date(), approvalReference: "review" }).validate(), /incomplete/);
  await assert.rejects(new models.EmployeeSalaryStructure({ ...base(), revision: 1, effectiveFrom: "2026-11-01", revisionReason: "Test", components: [{ code: "BASIC", label: "Basic", type: "earning", monthlyAmountPaise: 10, proratable: true }, { code: "BASIC", label: "Duplicate", type: "earning", monthlyAmountPaise: 10, proratable: true }] }).validate(), /Duplicate/);
});

test("query, bulk and unscoped document writes cannot bypass the boundary", async () => {
  const { withEmployeeWriteContext } = await import("../src/services/employeeWriteContext.js");
  await assert.rejects(withEmployeeWriteContext({ inTransaction: () => true }, { scope: { companyId: String(oid()), userId: String(oid()) } }, async () => {}), error => error.statusCode === 401);
  const employee = new models.Employee({ employeeCode: "E001", fullName: "Test", mobileNumber: "9876543210", joiningDate: "2026-11-30", role: "Driver", department: "Operations", employmentType: "full_time", createdBy: oid(), updatedBy: oid() });
  employee.leavingDate = null; employee.dateOfBirth = null;
  await employee.validate(); await assert.rejects(employee.save(), /executeHrOperation/);
  await assert.rejects(models.Employee.updateOne({}, { $set: { fullName: "Changed" } }), /executeHrOperation/);
  await assert.rejects(models.Employee.bulkWrite([{ deleteMany: { filter: {} } }]), /executeHrOperation/);
  await assert.rejects(models.Employee.insertMany([employee.toObject()]), /executeHrOperation/);
  await assert.rejects(models.Employee.deleteMany({}), /executeHrOperation/);
});
