import mongoose from "mongoose";
import { appendOnly, hrModelOptions, userField } from "./hrSchema.js";
import { integer, localDate, ref, subOptions, text } from "./employeeSchema.js";
import { employeeWriteContext } from "../services/employeeWriteContext.js";
import Attendance from "./employeeAttendance.model.js";
import { registerHrIndexes } from "../config/hrIndexes.js";

const snapshot = new mongoose.Schema({ status: { type: String, enum: Attendance.schema.path("status").enumValues, required: true },
  intervals: [new mongoose.Schema({ checkIn: Date, checkOut: Date }, subOptions)], workedMinutes: integer(0, 1440), overtimeMinutes: integer(0, 1440),
  shift: text(100), remarks: text(500), source: text(20), leaveType: text(64), approvalStatus: text(20), approvedBy: ref("User"), approvedAt: Date }, subOptions);
const schema = new mongoose.Schema({ employeeId: ref("Employee", true), attendanceId: ref("EmployeeAttendance", true), localDate: localDate(),
  actor: userField(), operationId: ref("HrOperation", true), action: { type: String, enum: ["mark", "correct", "approve"], required: true },
  previousVersion: integer(0, Number.MAX_SAFE_INTEGER, false), nextVersion: integer(), before: snapshot, after: { type: snapshot, required: true }, correctionReason: text(500, true),
}, hrModelOptions("employeeAttendanceRevisions"));
schema.pre("save", async function () {
  const context = employeeWriteContext(this.$session());
  if (!context.attendanceConstraintsChecked) {
    const { assertAttendanceRevisionConstraints } = await import("../services/hrConstraints.service.js");
    await assertAttendanceRevisionConstraints(); context.attendanceConstraintsChecked = true;
  }
  if (String(this.actor) !== context.scope.userId || String(this.operationId) !== String(context.operationId)) throw new Error("Attendance revision must match its authorized operation");
});
appendOnly(schema, "Attendance revisions");
registerHrIndexes(schema, "employeeAttendanceRevisions");
export default mongoose.models.EmployeeAttendanceRevision || mongoose.model("EmployeeAttendanceRevision", schema);
