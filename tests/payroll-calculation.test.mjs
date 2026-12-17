import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { calculatePayroll } from "../shared/payrollCalculation.mjs";
import { salarySettlement } from "../shared/payrollMoney.mjs";
import { attendanceDates } from "../shared/attendanceCalculations.mjs";
import { isScheduledDay } from "../shared/salaryCalculation.mjs";
import { payrollPolicyFixture, salaryFixture } from "./helpers/payrollPolicyFixture.mjs";
import { payrollSnapshotFields, payrollSourceHash, verifyFrozenPayroll } from "../src/services/payrollCalculation.service.js";
import Payroll from "../src/models/employeePayroll.model.js";
const ids = Array.from({ length: 20 }, (_, index) => String(index + 1).padStart(24, "0"));
function inputs(period = "2026-01", overrides = {}) {
  const first = `${period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const configuration = payrollPolicyFixture({ ...overrides, deductionPolicy: { companyConfirmed: true, jurisdiction: "Synthetic fixture", legalReviewReference: "Synthetic review", wageBaseCodes: ["BASIC"], maxTotalDeductionBps: 5000, maxFineBps: 100, rules: [{ code: "AUTH", kind: "deduction", label: "Fixture", legalBasis: "Synthetic", authorizationReference: "Fixture", maxPerAdjustmentPaise: 1000000, maxPerPeriodPaise: 1000000 }] } });
  return { asOfDate: "2026-12-17", period, employee: { _id: ids[1], employeeCode: "E1", fullName: "Fixture", role: "Driver", department: "Operations", employmentType: "full_time", joiningDate: first }, settings: { _id: ids[2], revision: 1, effectiveFrom: first, status: "approved", configurationVersion: 2, configuration }, structures: [salaryFixture({ _id: ids[3], effectiveFrom: first, overtimeEligible: true })], attendance: attendanceDates(first, end.toISOString().slice(0, 10)).filter(date => isScheduledDay(date, configuration)).map((localDate, index) => ({ _id: new mongoose.Types.ObjectId().toString(), version: 1, localDate, status: "present", approvalStatus: "approved", intervals: [], workedMinutes: 0, overtimeMinutes: 0 })), adjustments: [], advances: [], externalStatutory: [], sourceBlockers: [] };
}
function adjustment(value, type = "incentive", extra = {}) { return { _id: ids[4], employeeId: ids[1], payrollPeriod: "2026-01", approvalStatus: "approved", adjustmentType: type === "incentive" ? "performance_incentive" : "authorized_deduction", code: "FIXTURE", kind: type, amountPaise: value, entryType: "standard", reason: "Fixture", approvalReference: "review", deductionAuthorization: { policyCode: "AUTH", lawfulConfirmed: true, authorizationReference: "Fixture", employeeNoticeReference: "Fixture", employeeResponseReference: "Fixture" }, ...extra }; }
function advance(id, balance, installment, extra = {}) { return { _id: id, contractVersion: 2, approvalStatus: "approved", recoveryType: "installment", recoveryStartPeriod: "2026-01", scheduledRecoveryPaise: installment, recoveryPriority: 1, recoveryConsent: { confirmed: true, reference: "consent" }, facts: { disbursedOn: "2026-01-01", remainingAmountPaise: balance, reservedAmountPaise: 0, periodRecoveryPaise: 0 }, ...extra }; }
test("one deterministic engine itemizes earned salary, allowances, approved awards, tax and installments", () => {
  const value = inputs(); value.structures[0].components.push({ code: "ALLOWANCE", category: "allowance", label: "Allowance", type: "earning", monthlyAmountPaise: 31000, proratable: true });
  for (const [date, status] of [["2026-01-02", "absent"], ["2026-01-03", "half_day"], ["2026-01-05", "unpaid_leave"], ["2026-01-06", "paid_leave"]]) { const row = value.attendance.find(row => row.localDate === date); row.status = status; row.leaveType = "annual"; }
  value.adjustments = [adjustment(20000), adjustment(10000, "bonus", { _id: ids[5], adjustmentType: "attendance_bonus" }), adjustment(2000, "bonus", { _id: ids[6], adjustmentType: "overtime" }), adjustment(4000, "deduction", { _id: ids[7] })];
  value.settings.configuration.statutoryDeductions.obligations[0].applicable = true; value.settings.configuration.statutoryDeductions.rules = [{ code: "PF", method: "fixed_monthly", amountPaise: 5000, proratable: false, versionReference: "Synthetic fixed amount" }]; value.structures[0].applicableStatutoryCodes = ["PF"];
  value.advances = [advance(ids[8], 20000, 10000), advance(ids[9], 8000, 5000)];
  const before = structuredClone(value), result = calculatePayroll(value); assert.equal(result.ready, true, result.blockers.join(" "));
  assert.deepEqual(result.totals, { grossAmountPaise: 345500, deductionAmountPaise: 24000, netPayablePaise: 321500 }); assert.equal(result.recoveries.length, 2); assert.equal(result.salary.missingDays, 0);
  assert.equal(result.breakdown.find(line => line.code === "BASIC").absenceDeductionPaise, 25000); assert.equal(result.breakdown.filter(line => line.category === "advance_recovery").length, 2);
  assert.deepEqual(value, before); assert.deepEqual(calculatePayroll({ ...value, attendance: [...value.attendance].reverse(), adjustments: [...value.adjustments].reverse(), advances: [...value.advances].reverse() }), result);
});
test("paid calendar days are inferred without assuming missing scheduled attendance is absent", () => {
  const value = inputs(); let result = calculatePayroll(value); assert.equal(result.ready, true); assert.equal(result.totals.grossAmountPaise, 310000); assert.equal(result.salary.attendanceDays.filter(row => row.source === "calendar").length, 4);
  value.attendance.pop(); result = calculatePayroll(value); assert.equal(result.ready, false); assert.equal(result.totals, null); assert.match(result.blockers.join(" "), /not marked/); assert.equal(result.disbursementAmountPaise, 0);
  const pending = inputs(); pending.attendance[0].approvalStatus = "pending"; assert.equal(calculatePayroll(pending).ready, false);
});
test("joining, leaving, holidays, working-day and fixed divisors preserve exact revision segments", () => {
  const value = inputs("2024-02", { salaryDivisor: { basis: "working_days" }, holidayCalendar: [{ date: "2024-02-26", label: "Fixture" }] });
  value.employee.joiningDate = "2024-02-10"; value.employee.leavingDate = "2024-02-20"; value.structures.push(salaryFixture({ _id: ids[10], revision: 2, effectiveFrom: "2024-02-16", components: [{ code: "BASIC", label: "Increment", category: "base", type: "earning", monthlyAmountPaise: 620000, proratable: true }] }));
  const result = calculatePayroll(value); assert.equal(result.ready, true, result.blockers.join(" ")); assert.equal(result.salary.calendarDays, 29); assert.equal(result.salary.divisorDays, 24); assert.equal(result.salary.eligibleDays, 11); assert.equal(result.salary.segments.length, 2);
  const fixed = inputs("2026-02", { salaryDivisor: { basis: "fixed", days: 26 } }); assert.equal(calculatePayroll(fixed).totals.netPayablePaise, 310000);
});
test("deduction excess and fixed-divisor deficits retain their full signed amount for review", () => {
  const value = inputs(); value.adjustments = [adjustment(400000, "deduction")]; let result = calculatePayroll(value); assert.equal(result.state, "review_required"); assert.equal(result.totals.netPayablePaise, -90000); assert.equal(result.deductionDeficitPaise, 90000); assert.equal(result.adjustments[0].amountPaise, 400000); assert.equal(result.disbursementAmountPaise, 0);
  const fixed = inputs("2026-02", { salaryDivisor: { basis: "fixed", days: 1 } }); fixed.employee.joiningDate = "2026-02-28"; fixed.attendance.find(row => row.localDate === "2026-02-28").status = "absent";
  result = calculatePayroll(fixed); assert.equal(result.ready, false); assert.ok(result.totals.netPayablePaise < 0); assert.match(result.blockers.join(" "), /exceeds|exceed/);
});
test("only approved eligible adjustments and assessed external statutory amounts are applied", () => {
  const value = inputs(); value.adjustments = [adjustment(10000, "incentive", { approvalStatus: "pending" })]; assert.equal(calculatePayroll(value).totals.grossAmountPaise, 310000);
  value.settings.configuration.statutoryDeductions.obligations.find(row => row.code === "TDS").applicable = true; value.settings.configuration.statutoryDeductions.rules = [{ code: "TDS", method: "external_reviewed", versionReference: "Synthetic reviewed external" }]; value.structures[0].applicableStatutoryCodes = ["TDS"];
  assert.equal(calculatePayroll(value).ready, false);
  value.externalStatutory = [{ _id: ids[11], code: "TDS", amountPaise: 12345, revision: 1, payrollPeriod: "2026-01", status: "approved", ruleVersionReference: "Synthetic reviewed external" }]; assert.equal(calculatePayroll(value).totals.netPayablePaise, 297655);
  value.externalStatutory[0].status = "draft"; assert.equal(calculatePayroll(value).ready, false);
});
test("advance allocation shares salary and legal limits and carries the unrecovered amount without consuming debt", () => {
  const value = inputs(); value.advances = [advance(ids[8], 200000, 100000), advance(ids[9], 100000, 100000)]; const result = calculatePayroll(value);
  assert.equal(result.ready, true); assert.equal(result.recoveries.reduce((sum, row) => sum + row.amountPaise, 0), 62000); assert.equal(result.deferredAdvanceRecoveryPaise, 138000);
  const paid = salarySettlement(10000, 12000); assert.equal(paid.outstandingBalancePaise, 0); assert.equal(paid.overpaymentAmountPaise, 2000); assert.equal(paid.paymentStatus, "overpaid");
});
test("company-entered statutory bases can include approved variable earnings by explicit code", () => {
  const value = inputs(); value.adjustments = [adjustment(10000, "incentive", { code: "AWARD" })];
  value.settings.configuration.statutoryDeductions.obligations[0].applicable = true; value.settings.configuration.statutoryDeductions.rules = [{ code: "PF", method: "percentage_of_components", rateBps: 123, baseCodes: ["BASIC", "AWARD"], versionReference: "Synthetic, not a statutory default" }]; value.structures[0].applicableStatutoryCodes = ["PF"];
  const result = calculatePayroll(value); assert.equal(result.ready, true, result.blockers.join(" ")); assert.equal(result.totals.grossAmountPaise, 320000); assert.equal(result.statutoryLines[0].amountPaise, 3936); assert.equal(result.totals.netPayablePaise, 316064);
});
test("advance allocation beyond snapshot capacity requires review without presenting a payable total", async () => {
  const value = inputs();
  value.advances = Array.from({ length: 101 }, (_, index) => advance(String(100 + index).padStart(24, "0"), 1, 1));
  const result = calculatePayroll(value);
  assert.equal(result.ready, false); assert.equal(result.sourceReady, false); assert.equal(result.totals, null); assert.equal(result.disbursementAmountPaise, 0);
  assert.equal(result.recoveries.length, 0); assert.match(result.blockers.join(" "), /100 advance recovery lines/);
  assert.equal(value.advances.length, 101); assert.equal(value.advances[100].facts.remainingAmountPaise, 1);
  const row = new Payroll({ employeeId: value.employee._id, createdBy: ids[12], updatedBy: ids[12], payrollPeriod: value.period, ...payrollSnapshotFields({ inputs: value, result, sourceHash: payrollSourceHash(value) }), calculatedAt: new Date() });
  await row.validate(); assert.equal(verifyFrozenPayroll(row).sourceReady, false);
});
test("rounding and range checks remain exact and frozen payroll evidence detects tampering", async () => {
  const value = inputs(), result = calculatePayroll(value), calculation = { inputs: value, result, sourceHash: payrollSourceHash(value) };
  const row = new Payroll({ employeeId: value.employee._id, createdBy: ids[12], updatedBy: ids[12], payrollPeriod: value.period, ...payrollSnapshotFields(calculation), calculatedAt: new Date() });
  await row.validate(); assert.deepEqual(verifyFrozenPayroll(row).totals, result.totals);
  row.salaryComponents[0].amountPaise++; assert.throws(() => verifyFrozenPayroll(row), /differ/);
  const huge = inputs(); huge.structures[0].components.push({ ...huge.structures[0].components[0], code: "HUGE", category: "allowance", monthlyAmountPaise: Number.MAX_SAFE_INTEGER }); assert.equal(calculatePayroll(huge).state, "review_required");
  const hugeAbsence = inputs("2026-01", { salaryDivisor: { basis: "fixed", days: 26 } }); hugeAbsence.structures[0].components[0].monthlyAmountPaise = Number.MAX_SAFE_INTEGER;
  for (const row of hugeAbsence.attendance) row.status = "absent";
  const overflow = calculatePayroll(hugeAbsence); assert.equal(overflow.totals, null); assert.match(overflow.blockers.join(" "), /exact supported range/);
});

test("historical payroll evidence needs no company linkage and retains its original hash", async () => {
  const value = { ...inputs(), companyId: ids[0] }, original = structuredClone(value);
  const result = calculatePayroll(value), sourceHash = payrollSourceHash(value);
  const row = new Payroll({ employeeId: value.employee._id, createdBy: ids[12], updatedBy: ids[12], payrollPeriod: value.period,
    ...payrollSnapshotFields({ inputs: value, result, sourceHash }), calculatedAt: new Date() });
  await row.validate();
  assert.equal(row.company, undefined);
  assert.deepEqual(verifyFrozenPayroll(row).totals, result.totals);
  assert.equal(row.sourceHash, sourceHash); assert.deepEqual(value, original);
  row.calculationInputs.companyId = ids[19];
  assert.throws(() => verifyFrozenPayroll(row), /snapshot requires review/);
  row.calculationInputs.companyId = ids[0]; row.payrollPeriod = "2026-02";
  assert.throws(() => verifyFrozenPayroll(row), /snapshot requires review/);
  row.payrollPeriod = value.period; row.employeeId = ids[19];
  assert.throws(() => verifyFrozenPayroll(row), /snapshot requires review/);
});
