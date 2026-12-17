import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { attendanceEntries, attendanceClock, attendanceQuery } from "../src/services/attendanceContract.service.js";
import { attendanceDates, attendanceDayFacts, attendanceTotals } from "../shared/attendanceCalculations.mjs";
import Attendance from "../src/models/employeeAttendance.model.js";
import { safeRequestLogPath, isHrRequest } from "../src/utils/requestLogging.js";
const id = "000000000000000000000001", base = { employeeId: id, localDate: "2026-12-01", expectedVersion: null, status: "present" };
test("attendance dates, clocks and requests reject tenant selectors and ambiguous local times", () => {
  assert.equal(attendanceClock(base.localDate, "09:00", "Asia/Kolkata").toISOString(), "2026-12-01T03:30:00.000Z");
  assert.throws(() => attendanceClock("2026-11-01", "01:30", "America/New_York"), /ambiguous/);
  assert.throws(() => attendanceClock("2026-03-08", "02:30", "America/New_York"), /skipped/);
  assert.equal(attendanceClock("2026-11-01", "2026-11-01T01:30:00-04:00", "America/New_York").toISOString(), "2026-11-01T05:30:00.000Z");
  assert.throws(() => attendanceDates("2026-02-30", "2026-03-01")); assert.throws(() => attendanceDates("2026-01-01", "2026-12-31"));
  for (const query of [{ company: id }, { from: "2026-02-30" }, { employeeId: { $ne: id } }, { limit: "51" }, { from: "2026-12-01", to: "2026-01-01" }]) assert.throws(() => attendanceQuery(query, "Asia/Kolkata"));
  assert.equal(isHrRequest({ originalUrl: "/api/v1/attendance/mark" }), true); assert.equal(safeRequestLogPath({ originalUrl: "/api/v1/attendance/private/history" }), "/api/v1/attendance/:resource");
});
test("attendance commands enforce versions, bounded batches, corrections, clocks and explicit approval", () => {
  const entries = attendanceEntries({ entries: [{ ...base, checkIn: "09:00", checkOut: "17:30", overtimeMinutes: 30 }] }, "Asia/Kolkata");
  assert.equal(entries[0].workedMinutes, 510); assert.equal(entries[0].intervals[0].checkIn, "2026-12-01T03:30:00.000Z");
  for (const change of [{ company: id }, { expectedVersion: undefined }, { expectedVersion: -1 }, { expectedVersion: 0 }, { overtimeMinutes: 1.5 }, { checkOut: "17:00" }, { status: "paid_leave" }, { status: "approved" }, { approvedBy: id }]) assert.throws(() => attendanceEntries({ entries: [{ ...base, ...change }] }, "Asia/Kolkata"));
  assert.throws(() => attendanceEntries({ entries: [base, base] }, "Asia/Kolkata"));
  assert.throws(() => attendanceEntries({ entries: Array(26).fill(base) }, "Asia/Kolkata"));
  assert.throws(() => attendanceEntries({ approve: true, entries: [{ ...base, status: "not_marked" }] }, "Asia/Kolkata"));
  assert.equal(attendanceEntries({ entries: [{ ...base, expectedVersion: 0, correctionReason: "Correct shift" }] }, "Asia/Kolkata")[0].expectedVersion, 0);
});
test("open clocks, overlapping intervals and explicit Not Marked obey model validation", async () => {
  const fields = { company: new mongoose.Types.ObjectId(), employeeId: id, createdBy: new mongoose.Types.ObjectId(), updatedBy: new mongoose.Types.ObjectId(), localDate: base.localDate, status: "present", source: "manual" };
  await new Attendance({ ...fields, intervals: [{ checkIn: "2026-12-01T03:30:00Z" }], workedMinutes: 0 }).validate();
  await assert.rejects(new Attendance({ ...fields, intervals: [{ checkIn: "2026-12-01T03:30:00Z" }, { checkIn: "2026-12-01T04:30:00Z", checkOut: "2026-12-01T05:30:00Z" }], workedMinutes: 60 }).validate(), /open final interval/);
  await assert.rejects(new Attendance({ ...fields, status: "not_marked", workedMinutes: 1 }).validate(), /Not marked/);
});
test("missing and ineligible days never become absence; payable totals require approved policy and records", () => {
  const policy = { weeklyOff: [0], halfDay: { paidFractionBps: 5000 }, paidLeave: { paidTypes: ["annual"] } };
  const day = (date, record, eligible = true) => ({ date, record, ...attendanceDayFacts(date, record, policy, eligible) });
  const days = [day("2026-12-01", null, false), day("2026-12-02", { status: "present", approvalStatus: "approved" }), day("2026-12-03", { status: "half_day", approvalStatus: "approved" }), day("2026-12-04", { status: "paid_leave", leaveType: "annual", approvalStatus: "approved" }), day("2026-12-05", { status: "absent", approvalStatus: "pending" }), day("2026-12-06", null), day("2026-12-07", null)];
  const totals = attendanceTotals(days);
  assert.equal(totals.eligibleDays, 6); assert.equal(totals.absentDays, 1); assert.equal(totals.notMarkedDays, 2); assert.equal(totals.payableAttendanceDays, 2.5); assert.equal(totals.scheduledWorkingDays, 5);
  assert.equal(attendanceTotals([{ ...attendanceDayFacts("2026-12-01", { status: "present", approvalStatus: "approved" }, null) }]).payableAttendanceDays, null);
  assert.equal(attendanceDayFacts("2026-12-01", { status: "absent", approvalStatus: "rejected" }, policy).status, "not_marked");
});
