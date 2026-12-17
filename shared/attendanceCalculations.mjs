export const ATTENDANCE_STATUSES = Object.freeze(["present", "absent", "half_day", "paid_leave", "unpaid_leave", "weekly_off", "holiday", "not_marked"]);
export const ATTENDANCE_TOTAL_FIELDS = Object.freeze({ present: "presentDays", absent: "absentDays", half_day: "halfDays", paid_leave: "paidLeaveDays", unpaid_leave: "unpaidLeaveDays", weekly_off: "weeklyOffs", holiday: "holidays", not_marked: "notMarkedDays" });
export const validAttendanceDate = value => typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export function attendanceDates(from, to) {
  if (!validAttendanceDate(from) || !validAttendanceDate(to) || from > to) throw new Error("Enter a valid attendance date range");
  const length = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (length > 92) throw new Error("Attendance date ranges are limited to 92 days");
  return Array.from({ length }, (_, index) => new Date(Date.parse(from) + index * 86400000).toISOString().slice(0, 10));
}
export const companyAttendanceDate = (now, timezone) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
export function attendancePolicy(settings, date) { return settings.find(row => row.effectiveFrom <= date)?.configuration || null; }
export function attendanceDayFacts(date, record, policy, eligible = true) {
  if (!eligible) return { eligible: false, scheduled: false, status: "not_applicable", payableUnitsBps: 0 };
  const status = record?.approvalStatus === "rejected" ? "not_marked" : record?.status || "not_marked";
  const weeklyOff = policy?.weeklyOff?.includes(new Date(`${date}T00:00:00Z`).getUTCDay()) || false;
  const holiday = policy?.holidayCalendar?.some(day => day.date === date) || false;
  const scheduled = policy?.policyVersion === 2 ? !weeklyOff && !holiday : !["weekly_off", "holiday"].includes(status) && (status !== "not_marked" || !weeklyOff && !holiday);
  let units = 0;
  if (record?.approvalStatus === "approved") {
    if (["present", "weekly_off", "holiday"].includes(status)) units = 10000;
    if (status === "half_day") units = policy?.halfDay?.remainingTreatment === "approved_leave" ? policy?.paidLeave?.paidTypes?.includes(record.leaveType) ? 10000 : null : policy?.halfDay?.paidFractionBps ?? null;
    if (status === "paid_leave") units = policy?.paidLeave?.paidTypes?.includes(record.leaveType) ? 10000 : null;
  }
  return { eligible: true, status, scheduled, payableUnitsBps: policy ? units : null };
}
export function attendanceTotals(days) {
  const totals = { eligibleDays: 0, scheduledWorkingDays: 0, presentDays: 0, absentDays: 0, halfDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, weeklyOffs: 0, holidays: 0, notMarkedDays: 0, pendingDays: 0, workedMinutes: 0, overtimeMinutes: 0, payableAttendanceDays: 0 };
  let units = 0, ready = true;
  for (const day of days) {
    if (!day.eligible) continue;
    totals.eligibleDays++; totals.scheduledWorkingDays += Number(day.scheduled);
    totals[ATTENDANCE_TOTAL_FIELDS[day.status]]++;
    totals.pendingDays += Number(day.record?.approvalStatus === "pending" && day.status !== "not_marked");
    totals.workedMinutes += day.record?.workedMinutes || 0; totals.overtimeMinutes += day.record?.overtimeMinutes || 0;
    if (day.payableUnitsBps === null) ready = false; else units += day.payableUnitsBps;
  }
  totals.payableAttendanceDays = ready ? units / 10000 : null;
  return totals;
}
