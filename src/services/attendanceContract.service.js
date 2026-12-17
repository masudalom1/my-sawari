import { onlyKeys, employeeId } from "./employeeContract.service.js";
import { ATTENDANCE_STATUSES, attendanceDates, validAttendanceDate, companyAttendanceDate } from "../../shared/attendanceCalculations.mjs";
import ApiError from "../utils/ApiError.js";

const invalid = message => { throw new ApiError(400, message || "Invalid attendance request"); };
export function attendanceQuery(query, timezone) {
  onlyKeys(query, ["from", "to", "employeeId", "q", "department", "page", "limit"]);
  if (Object.values(query).some(value => typeof value !== "string")) invalid();
  const from = query.from || companyAttendanceDate(new Date(), timezone), to = query.to || from;
  let dates; try { dates = attendanceDates(from, to); } catch (error) { invalid(error.message); }
  const page = query.page || "1", limit = query.limit || "25";
  if (!/^[1-9]\d{0,2}$/.test(page) || !/^(?:[1-9]|[1-4]\d|50)$/.test(limit) || (Number(page) - 1) * Number(limit) > 10000) invalid("Narrow attendance filters or use a valid page size");
  const filter = { joiningDate: { $lte: to }, $or: [{ leavingDate: null }, { leavingDate: { $gte: from } }] };
  if (query.employeeId) filter._id = employeeId(query.employeeId);
  if (query.department !== undefined) { if (!query.department.trim() || query.department.length > 100) invalid(); filter.department = query.department.trim(); }
  if (query.q !== undefined) {
    const q = query.q.trim(); if (q.length < 2 || q.length > 80) invalid("Search needs 2–80 characters");
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$and = [{ $or: [{ employeeCode: new RegExp(`^${escape(q.toUpperCase())}`) }, { searchName: new RegExp(`^${escape(q.normalize("NFKC").toUpperCase())}`) }, { searchName: { $exists: false }, fullName: new RegExp(`^${escape(q)}`, "i") }] }];
  }
  return { from, to, dates, filter, page: Number(page), limit: Number(limit) };
}
// Offset-bearing instants are accepted from integrations. Wall clock input is
// interpreted on the attendance date in company time, never the server timezone.
export function attendanceClock(date, value, timezone) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") invalid("Invalid clock time");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    if (!validAttendanceDate(value.slice(0, 10))) invalid("Invalid clock date");
    const instant = new Date(value); if (!Number.isFinite(instant.getTime())) invalid("Invalid clock instant"); return instant;
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) invalid("Clock time must be HH:mm or an offset-bearing timestamp");
  const desired = `${date}T${value}:00`, naive = Date.parse(`${desired}Z`);
  const format = instant => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(instant).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  };
  const candidates = new Set();
  for (const hours of [-24, 0, 24]) {
    const sample = naive + hours * 3600000, offset = Date.parse(`${format(new Date(sample))}Z`) - sample;
    const instant = naive - offset;
    if (format(new Date(instant)) === desired) candidates.add(instant);
  }
  if (candidates.size !== 1) invalid("Clock time is skipped or ambiguous in company timezone; supply a timestamp with its UTC offset");
  return new Date([...candidates][0]);
}
export function attendanceEntries(body, timezone, { approve = false } = {}) {
  onlyKeys(body, approve ? ["entries"] : ["entries", "approve"]);
  if (!Array.isArray(body.entries) || !body.entries.length || body.entries.length > 25 || body.approve !== undefined && typeof body.approve !== "boolean") invalid("Choose 1–25 attendance entries");
  const seen = new Set();
  return body.entries.map(entry => {
    onlyKeys(entry, ["employeeId", "localDate", "expectedVersion", ...(approve ? [] : ["status", "checkIn", "checkOut", "intervals", "workedMinutes", "overtimeMinutes", "shift", "remarks", "source", "leaveType", "correctionReason"])]);
    const employee = String(employeeId(entry.employeeId));
    if (!validAttendanceDate(entry.localDate) || entry.expectedVersion !== null && (!Number.isSafeInteger(entry.expectedVersion) || entry.expectedVersion < 0)) invalid("A date and explicit expectedVersion (null for a missing record) are required");
    const identity = `${employee}:${entry.localDate}`; if (seen.has(identity)) invalid("Duplicate employee/date in attendance batch"); seen.add(identity);
    const data = { employeeId: employee, localDate: entry.localDate, expectedVersion: entry.expectedVersion };
    if (approve) { if (data.expectedVersion === null) invalid("Only saved attendance can be approved"); return data; }
    if (!ATTENDANCE_STATUSES.includes(entry.status)) invalid("Choose a valid attendance status");
    for (const field of ["shift", "remarks", "leaveType", "correctionReason"]) if (entry[field] !== undefined && (typeof entry[field] !== "string" || entry[field].length > (field === "shift" ? 100 : field === "leaveType" ? 64 : 500))) invalid();
    if (entry.expectedVersion !== null && !entry.correctionReason?.trim()) invalid("A correction reason is required when changing existing attendance");
    if (entry.source !== undefined && !["manual", "import", "device"].includes(entry.source)) invalid("Invalid attendance source");
    if (entry.intervals !== undefined && (!Array.isArray(entry.intervals) || entry.intervals.length > 12 || entry.checkIn || entry.checkOut)) invalid("Use up to 12 clock intervals or one check-in/out pair");
    const clocks = entry.intervals ?? (entry.checkIn || entry.checkOut ? [{ checkIn: entry.checkIn, checkOut: entry.checkOut }] : []);
    const intervals = clocks.map(clock => {
      onlyKeys(clock, ["checkIn", "checkOut"]);
      const checkIn = attendanceClock(entry.localDate, clock.checkIn, timezone), checkOut = attendanceClock(entry.localDate, clock.checkOut, timezone);
      if (!checkIn || checkOut && checkOut <= checkIn) invalid("Check-out must follow check-in within the attendance day");
      return { checkIn: checkIn.toISOString(), ...(checkOut && { checkOut: checkOut.toISOString() }) };
    });
    const ordered = [...intervals].sort((a, b) => Date.parse(a.checkIn) - Date.parse(b.checkIn));
    if (ordered.some((interval, index) => !interval.checkOut && index !== ordered.length - 1 || index && (!ordered[index - 1].checkOut || Date.parse(interval.checkIn) < Date.parse(ordered[index - 1].checkOut)))) invalid("Clock intervals must not overlap; only the final check-in may remain open");
    const workedMinutes = intervals.length ? Math.floor(intervals.reduce((total, interval) => total + (interval.checkOut ? Date.parse(interval.checkOut) - Date.parse(interval.checkIn) : 0), 0) / 60000) : entry.workedMinutes ?? 0;
    const overtimeMinutes = entry.overtimeMinutes ?? 0;
    if (![workedMinutes, overtimeMinutes].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 1440) || overtimeMinutes > workedMinutes) invalid("Overtime must be within total worked minutes");
    if (["paid_leave", "unpaid_leave"].includes(entry.status) && !entry.leaveType?.trim()) invalid("Leave type is required for leave attendance");
    if (entry.status === "not_marked" && (intervals.length || workedMinutes || overtimeMinutes || body.approve)) invalid("Not marked cannot contain time or be approved");
    return { ...data, status: entry.status, intervals, workedMinutes, overtimeMinutes,
      shift: entry.shift?.trim() || "", remarks: entry.remarks?.trim() || "", source: entry.source || "manual", leaveType: entry.leaveType?.trim() || "", correctionReason: entry.correctionReason?.trim() || "Initial attendance marking" };
  });
}
