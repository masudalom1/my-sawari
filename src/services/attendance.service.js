import { createHash } from "node:crypto";
import mongoose from "mongoose";
import Employee from "../models/employee.model.js";
import Attendance from "../models/employeeAttendance.model.js";
import Revision from "../models/employeeAttendanceRevision.model.js";
import Payroll from "../models/employeePayroll.model.js";
import Settings from "../models/employeePayrollSettings.model.js";
import { attendanceDayFacts, attendancePolicy, attendanceTotals } from "../../shared/attendanceCalculations.mjs";
import { attendanceEntries, attendanceQuery } from "./attendanceContract.service.js";
import { hrFilter } from "./hrAccess.service.js";
import { employeePermissions, employeeRecord } from "./employee.service.js";
import { executeHrOperation, validateOperationIdentity } from "./hrOperation.service.js";
import { PERMISSIONS as P } from "../config/rbacPermissions.js";
import { employeeId, onlyKeys } from "./employeeContract.service.js";
import ApiError from "../utils/ApiError.js";

const FIELDS = ["status", "intervals", "workedMinutes", "overtimeMinutes", "shift", "remarks", "source", "leaveType", "approvalStatus", "approvedBy", "approvedAt"];
function snapshot(row) { return Object.fromEntries(FIELDS.filter(field => row[field] !== undefined).map(field => [field, row[field]?.toObject?.() ?? row[field]])); }
export function attendanceRecordDto(row) { return { id: String(row._id), version: row.version, ...snapshot(row) }; }
async function policies(scope, query, session) {
  const projection = "effectiveFrom configuration.policyVersion configuration.timezone configuration.weeklyOff configuration.halfDay configuration.paidLeave configuration.holidayCalendar";
  const previous = await Settings.findOne(hrFilter(scope, { status: "approved", effectiveFrom: { $lte: query.from } })).select(projection).sort({ effectiveFrom: -1 }).session(session).maxTimeMS(5000).lean();
  const within = await Settings.find(hrFilter(scope, { status: "approved", effectiveFrom: { $gt: query.from, $lte: query.to } })).select(projection).sort({ effectiveFrom: -1 }).session(session).maxTimeMS(5000).lean();
  return [...within, ...(previous ? [previous] : [])];
}
export async function readAttendance(req, summary = false) {
  const query = attendanceQuery(req.query, req.hrConfiguration.timezone), scope = req.hrActor;
  return mongoose.connection.transaction(async session => {
    const settings = await policies(scope, query, session);
    const policyReady = query.dates.every(date => attendancePolicy(settings, date)?.timezone === req.hrConfiguration.timezone);
    const meta = { from: query.from, to: query.to, dates: query.dates, timezone: req.hrConfiguration.timezone, policyReady,
      scheduleBasis: policyReady ? "approved_workweek_and_daily_records" : "employment_dates_and_recorded_offs", payableBasis: "approved_attendance_and_approved_payroll_rules" };
    if (summary) {
      const groups = await Employee.aggregate([
        { $match: hrFilter(scope, query.filter) },
        { $lookup: { from: "employeeAttendance", let: { employee: "$_id" }, pipeline: [
          { $match: { $expr: { $and: [{ $eq: ["$employeeId", "$$employee"] }, { $gte: ["$localDate", query.from] }, { $lte: ["$localDate", query.to] }] } } },
          { $project: { localDate: 1, status: 1, approvalStatus: 1 } },
        ], as: "records" } },
        { $project: { dates: { $filter: { input: query.dates, as: "date", cond: { $and: [{ $gte: ["$$date", "$joiningDate"] }, { $or: [{ $eq: [{ $ifNull: ["$leavingDate", null] }, null] }, { $lte: ["$$date", "$leavingDate"] }] }] } } }, records: 1 } },
        { $unwind: "$dates" },
        { $set: { record: { $arrayElemAt: [{ $filter: { input: "$records", as: "record", cond: { $eq: ["$$record.localDate", "$dates"] } } }, 0] } } },
        { $group: { _id: { date: "$dates", status: { $cond: [{ $eq: ["$record.approvalStatus", "rejected"] }, "not_marked", { $ifNull: ["$record.status", "not_marked"] }] } }, count: { $sum: 1 } } },
      ]).session(session).option({ maxTimeMS: 5000 });
      const metrics = { totalScheduledEmployees: 0, eligibleEmployeeDays: 0, present: 0, absent: 0, half_day: 0, on_leave: 0, not_marked: 0, weekly_off: 0, holiday: 0 };
      for (const group of groups) {
        const { date, status } = group._id, policy = attendancePolicy(settings, date), facts = attendanceDayFacts(date, { status }, policy?.timezone === req.hrConfiguration.timezone ? policy : null);
        metrics.eligibleEmployeeDays += group.count;
        if (facts.scheduled) metrics.totalScheduledEmployees += group.count;
        if (["paid_leave", "unpaid_leave"].includes(status)) metrics.on_leave += group.count;
        else if (status !== "not_marked" || facts.scheduled) metrics[status] += group.count;
      }
      return { ...meta, metrics };
    }
    const rows = await Employee.find(hrFilter(scope, query.filter)).select("employeeCode fullName role department joiningDate leavingDate employmentStatus").sort({ employeeCode: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).session(session).maxTimeMS(5000).lean();
    const total = await Employee.countDocuments(hrFilter(scope, query.filter)).session(session).maxTimeMS(5000);
    const ids = rows.map(row => row._id);
    const records = ids.length ? await Attendance.find(hrFilter(scope, { employeeId: { $in: ids }, localDate: { $gte: query.from, $lte: query.to } })).select(`employeeId localDate version ${FIELDS.join(" ")}`).session(session).maxTimeMS(5000).lean() : [];
    const finalized = ids.length ? await Payroll.find(hrFilter(scope, { employeeId: { $in: ids }, payrollPeriod: { $gte: query.from.slice(0, 7), $lte: query.to.slice(0, 7) }, status: { $in: ["approved", "posted"] } })).select("employeeId payrollPeriod").session(session).maxTimeMS(5000).lean() : [];
    const recordMap = new Map(records.map(row => [`${row.employeeId}:${row.localDate}`, row])), locked = new Set(finalized.map(row => `${row.employeeId}:${row.payrollPeriod}`));
    return { ...meta, employees: rows.map(employee => {
      const days = query.dates.map(date => {
        const record = recordMap.get(`${employee._id}:${date}`), eligible = date >= employee.joiningDate && (!employee.leavingDate || date <= employee.leavingDate);
        const policy = attendancePolicy(settings, date);
        return { date, ...attendanceDayFacts(date, record, policy?.timezone === req.hrConfiguration.timezone ? policy : null, eligible), locked: locked.has(`${employee._id}:${date.slice(0, 7)}`), record: record ? attendanceRecordDto(record) : null };
      });
      return { id: String(employee._id), employeeCode: employee.employeeCode, fullName: employee.fullName, role: employee.role, department: employee.department, employmentStatus: employee.employmentStatus, days, totals: attendanceTotals(days) };
    }), pagination: { page: query.page, limit: query.limit, total, hasMore: query.page * query.limit < total } };
  }, { readConcern: { level: "snapshot" }, readPreference: "primary", maxCommitTimeMS: 5000 });
}
export async function writeAttendance(req, { approve = false } = {}) {
  onlyKeys(req.query, []);
  const entries = attendanceEntries(req.body, req.hrConfiguration.timezone, { approve });
  const approving = approve || req.body.approve === true;
  const requiredPermissions = [P.attendance.view, ...(approve ? [] : [P.attendance.edit]), ...(approving ? [P.attendance.approve] : [])];
  await employeePermissions(req, requiredPermissions);
  const commandNamespace = approve ? "attendance.approve" : "attendance.mark", idempotencyKey = req.get("Idempotency-Key");
  validateOperationIdentity(commandNamespace, idempotencyKey);
  const entityId = new mongoose.Types.ObjectId(createHash("sha256").update(JSON.stringify([req.hrActor.userId, commandNamespace, idempotencyKey])).digest("hex").slice(0, 24));
  return executeHrOperation({ scope: req.hrActor, commandNamespace, idempotencyKey, expectedVersion: 0, payload: { entries, approving }, requiredPermissions,
    audit: { action: commandNamespace, entityType: "EmployeeAttendanceBatch", entityId, changedFields: ["attendance"] },
    execute: async ({ scope, session, operationId }) => {
      const resources = [];
      for (const entry of entries) {
        await employeeRecord(scope, entry.employeeId, { session, select: "_id" });
        let row = await Attendance.findOne(hrFilter(scope, { employeeId: entry.employeeId, localDate: entry.localDate })).session(session);
        if (row ? row.version !== entry.expectedVersion : entry.expectedVersion !== null) throw new ApiError(409, "Attendance changed; refresh before retrying the batch");
        const before = row ? snapshot(row) : undefined, previousVersion = row?.version;
        if (approve && (!row || row.status === "not_marked" || row.approvalStatus !== "pending")) throw new ApiError(409, "Only pending marked attendance can be approved");
        row ||= new Attendance({ employeeId: entry.employeeId, localDate: entry.localDate, createdBy: scope.userId });
        if (!approve) for (const field of ["status", "intervals", "workedMinutes", "overtimeMinutes", "shift", "remarks", "source", "leaveType"]) row[field] = entry[field];
        Object.assign(row, { approvalStatus: approving ? "approved" : "pending", approvedBy: approving ? scope.userId : null, approvedAt: approving ? new Date() : null, updatedBy: scope.userId });
        await row.save({ session });
        await Revision.create([{ employeeId: row.employeeId, attendanceId: row._id, localDate: row.localDate, actor: scope.userId, operationId,
          action: approve ? "approve" : before ? "correct" : "mark", previousVersion, nextVersion: row.version, before, after: snapshot(row), correctionReason: approve ? "Attendance approval" : entry.correctionReason }], { session });
        resources.push({ entityType: "EmployeeAttendance", entityId: row._id });
      }
      return resources;
    } });
}
export async function attendanceHistory(req) {
  onlyKeys(req.query, ["before", "beforeId", "limit"]);
  if (Object.values(req.query).some(value => typeof value !== "string") || Boolean(req.query.before) !== Boolean(req.query.beforeId) || req.query.limit !== undefined && !/^(?:[1-9]|[1-4]\d|50)$/.test(req.query.limit)) throw new ApiError(400, "Invalid attendance history query");
  const record = await Attendance.findOne(hrFilter(req.hrActor, { _id: employeeId(req.params.id) })).select("_id").maxTimeMS(5000);
  if (!record) throw new ApiError(404, "Attendance record not found");
  const filter = { attendanceId: record._id }, limit = Number(req.query.limit || 25);
  if (req.query.before) {
    const at = new Date(req.query.before); if (!Number.isFinite(at.getTime())) throw new ApiError(400, "Invalid attendance history cursor");
    filter.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: employeeId(req.query.beforeId) } }];
  }
  const rows = await Revision.find(hrFilter(req.hrActor, filter)).select("action actor localDate before after previousVersion nextVersion correctionReason createdAt").sort({ createdAt: -1, _id: -1 }).limit(limit + 1).maxTimeMS(5000).lean();
  return { events: rows.slice(0, limit).map(row => ({ id: String(row._id), action: row.action, actor: String(row.actor), localDate: row.localDate, before: row.before, after: row.after, previousVersion: row.previousVersion ?? null, nextVersion: row.nextVersion, correctionReason: row.correctionReason, at: row.createdAt })),
    next: rows.length > limit ? { before: rows[limit - 1].createdAt.toISOString(), beforeId: String(rows[limit - 1]._id) } : null };
}
