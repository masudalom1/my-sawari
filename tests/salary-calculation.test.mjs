import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateSalaryPreview, isScheduledDay, salaryDueDate, roundedRatio } from "../shared/salaryCalculation.mjs";
import { payrollConfigurationReadiness } from "../shared/payrollConfiguration.mjs";
import { attendanceDates, attendanceDayFacts } from "../shared/attendanceCalculations.mjs";
import { payrollPolicyFixture as policy, salaryFixture as salary } from "./helpers/payrollPolicyFixture.mjs";

function input(period = "2026-01", config = policy()) {
  const first = `${period}-01`, end = new Date(`${first}T00:00:00Z`); end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { period, employee: { joiningDate: first }, settings: { _id: "policy", status: "approved", effectiveFrom: first, revision: 1, configuration: config }, structures: [salary({ effectiveFrom: first })], attendance: attendanceDates(first, end.toISOString().slice(0, 10)).map(localDate => ({ localDate, status: isScheduledDay(localDate, config) ? "present" : "weekly_off", approvalStatus: "approved" })) };
}
test("calendar proration preserves exact dated salary increments and component history", () => {
  const value = input(); value.structures.push(salary({ _id: "new", revision: 2, effectiveFrom: "2026-01-16", components: [{ code: "BASIC", label: "New base", category: "base", type: "earning", monthlyAmountPaise: 620000, proratable: true }] }));
  const result = calculateSalaryPreview(value); assert.equal(result.ready, true); assert.equal(result.grossAmountPaise, 470000); assert.equal(result.divisorDays, 31);
  assert.deepEqual(result.segments.map(row => [row.from, row.through, row.components[0].amountPaise]), [["2026-01-01", "2026-01-15", 150000], ["2026-01-16", "2026-01-31", 320000]]);
  assert.equal(value.structures[0].components[0].monthlyAmountPaise, 310000);
});
test("calendar divisor follows real month length including leap years", () => {
  for (const [period, days] of [["2024-02", 29], ["2026-02", 28], ["2026-04", 30], ["2026-01", 31]]) {
    const value = input(period); value.attendance.find(row => isScheduledDay(row.localDate, value.settings.configuration)).status = "absent";
    const result = calculateSalaryPreview(value); assert.equal(result.ready, true); assert.equal(result.divisorDays, days); assert.equal(result.grossAmountPaise, Math.round(310000 * (days - 1) / days));
  }
});
test("working-day divisor excludes confirmed weekly offs and holidays", () => {
  const config = policy({ salaryDivisor: { basis: "working_days" }, holidayCalendar: [{ date: "2024-02-26", label: "Fixture holiday" }] }), value = input("2024-02", config);
  const result = calculateSalaryPreview(value); assert.equal(result.ready, true); assert.equal(result.divisorDays, 24); assert.equal(result.grossAmountPaise, 310000);
  value.attendance.find(row => row.localDate === "2024-02-01").status = "absent";
  assert.equal(calculateSalaryPreview(value).grossAmountPaise, Math.round(310000 * 23 / 24));
  assert.equal(attendanceDayFacts("2024-02-26", null, config).scheduled, false);
  assert.equal(attendanceDayFacts("2024-02-25", { status: "present", approvalStatus: "approved" }, config).scheduled, false);
});
test("fixed divisor pays a full month once, then deducts loss once without a calendar-day overpayment", () => {
  const value = input("2026-02", policy({ salaryDivisor: { basis: "fixed", days: 26 }, halfDay: { paidFractionBps: 2500, remainingTreatment: "unpaid" } }));
  value.structures[0].components[0].monthlyAmountPaise = 2600000;
  assert.equal(calculateSalaryPreview(value).grossAmountPaise, 2600000);
  value.attendance[1].status = "absent"; value.attendance[2].status = "absent"; value.attendance[3].status = "half_day";
  assert.equal(calculateSalaryPreview(value).grossAmountPaise, 2325000);
  const partial = input("2026-02", value.settings.configuration); partial.employee.joiningDate = "2026-02-15"; partial.structures[0].components[0].monthlyAmountPaise = 2600000;
  assert.equal(calculateSalaryPreview(partial).grossAmountPaise, 1300000);
});
test("employment boundaries and non-proratable allowances are split once across revisions", () => {
  const value = input(); value.employee = { joiningDate: "2026-01-10", leavingDate: "2026-01-20" };
  value.attendance = value.attendance.filter(row => row.localDate >= value.employee.joiningDate && row.localDate <= value.employee.leavingDate);
  value.structures[0].components.push({ code: "ALLOWANCE", label: "Fixed allowance", category: "allowance", type: "earning", monthlyAmountPaise: 3100, proratable: false });
  const result = calculateSalaryPreview(value); assert.equal(result.ready, true); assert.equal(result.eligibleDays, 11); assert.equal(result.grossAmountPaise, 111100);
});
test("missing, pending and open attendance never becomes assumed absence or a numeric salary", () => {
  for (const change of [value => value.attendance.pop(), value => { value.attendance[0].approvalStatus = "pending"; }, value => { value.attendance[0].intervals = [{ checkIn: "2026-01-01T00:00:00Z" }]; }]) {
    const value = input(); change(value); const result = calculateSalaryPreview(value); assert.equal(result.ready, false); assert.equal(result.grossAmountPaise, null); assert.equal(result.segments[0].components[0].amountPaise, null);
  }
});
test("paid leave and the remaining half day use the reviewed eligibility policy", () => {
  const value = input("2026-01", policy({ halfDay: { paidFractionBps: 5000, remainingTreatment: "approved_leave" } }));
  value.attendance[0].status = "half_day"; assert.equal(calculateSalaryPreview(value).ready, false);
  value.attendance[0].leaveType = "annual"; assert.equal(calculateSalaryPreview(value).grossAmountPaise, 310000);
  value.attendance[0].status = "paid_leave"; value.attendance[0].leaveType = "unreviewed"; assert.equal(calculateSalaryPreview(value).ready, false);
});
test("rounding is exact for ties, rupee increments, large inputs and all three policies", () => {
  assert.equal(roundedRatio(1n, 2n, { mode: "half_up", incrementPaise: 1 }), 1);
  assert.equal(roundedRatio(1n, 2n, { mode: "half_even", incrementPaise: 1 }), 0);
  assert.equal(roundedRatio(3n, 2n, { mode: "half_even", incrementPaise: 1 }), 2);
  assert.equal(roundedRatio(199n, 100n, { mode: "floor", incrementPaise: 1 }), 1);
  assert.equal(roundedRatio(150n, 1n, { mode: "half_even", incrementPaise: 100 }), 200);
  assert.equal(roundedRatio(BigInt(Number.MAX_SAFE_INTEGER), 1n, { mode: "half_up", incrementPaise: 1 }), Number.MAX_SAFE_INTEGER);
  assert.throws(() => roundedRatio(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 1n, { mode: "half_up", incrementPaise: 1 }), /exact paise/);
});
test("statutory confirmation is explicit and formulas use only synthetic company-entered rules", () => {
  const config = policy(); config.statutoryDeductions.companyConfirmed = false; assert.equal(payrollConfigurationReadiness(config).ready, false);
  config.statutoryDeductions.companyConfirmed = true; config.statutoryDeductions.obligations[0].applicable = true; assert.equal(payrollConfigurationReadiness(config).ready, false);
  config.statutoryDeductions.rules = [{ code: "PF", versionReference: "synthetic-not-a-legal-rate", method: "percentage_of_components", rateBps: 123, baseCodes: ["BASIC"] }];
  const value = input("2026-01", config); value.structures[0].applicableStatutoryCodes = ["PF"];
  let result = calculateSalaryPreview(value); assert.equal(result.ready, true); assert.equal(result.deductionAmountPaise, 3813); assert.equal(result.salaryAfterStatutoryPaise, 306187);
  config.statutoryDeductions.rules[0].maximumPaise = 3000; assert.equal(calculateSalaryPreview(value).deductionAmountPaise, 3000);
  config.statutoryDeductions.rules[0] = { code: "PF", versionReference: "external", method: "external_reviewed" }; result = calculateSalaryPreview(value); assert.equal(result.ready, false); assert.equal(result.salaryAfterStatutoryPaise, null);
});
test("due dates clamp to month end and use only the approved working calendar", () => {
  const config = policy({ holidayCalendar: [{ date: "2026-03-02", label: "Fixture" }] });
  assert.equal(salaryDueDate("2026-01", { dayOfMonth: 31, monthOffset: 1, nonWorkingDayRule: "calendar_day" }, config), "2026-02-28");
  assert.equal(salaryDueDate("2026-02", { dayOfMonth: 2, monthOffset: 1, nonWorkingDayRule: "preceding_working_day" }, config), "2026-02-28");
});
