import mongoose from "mongoose";
import { bounded, employeeFields, employeeOptions, guardEmployeeModel, integer, localDate, ref, subOptions, text } from "./employeeSchema.js";

const interval = new mongoose.Schema({ checkIn: { type: Date, required: true }, checkOut: Date }, subOptions);
const schema = new mongoose.Schema({
  ...employeeFields(), localDate: { ...localDate(), immutable: true },
  status: { type: String, enum: ["present", "absent", "half_day", "paid_leave", "unpaid_leave", "weekly_off", "holiday", "not_marked"], required: true },
  // Multiple clock intervals may exist inside the single authoritative day.
  intervals: bounded(interval, 12), workedMinutes: { ...integer(0, 1440), default: 0 }, overtimeMinutes: { ...integer(0, 1440), default: 0 },
  source: { type: String, enum: ["manual", "import", "device"], required: true },
  leaveType: text(64), approvalStatus: { type: String, enum: ["pending", "approved", "rejected"], default: "pending", required: true },
  approvedBy: ref("User"), approvedAt: Date, reason: text(500), shift: text(100), remarks: text(500),
}, employeeOptions("employeeAttendance"));
schema.pre("validate", function () {
  const ordered = [...this.intervals].sort((a, b) => a.checkIn - b.checkIn);
  if (ordered.some((item, i) => item.checkOut && item.checkOut <= item.checkIn || !item.checkOut && i !== ordered.length - 1 || i && (!ordered[i - 1].checkOut || item.checkIn < ordered[i - 1].checkOut))) this.invalidate("intervals", "Clock intervals must be positive and non-overlapping, with at most one open final interval");
  if (this.intervals.length && this.workedMinutes !== Math.floor(ordered.reduce((sum, item) => sum + (item.checkOut ? item.checkOut - item.checkIn : 0), 0) / 60000)) this.invalidate("workedMinutes", "Worked minutes must match closed clock intervals");
  if (this.overtimeMinutes > this.workedMinutes) this.invalidate("overtimeMinutes", "Overtime cannot exceed worked time");
  if (this.approvalStatus === "approved" && (!this.approvedBy || !this.approvedAt)) this.invalidate("approvedBy", "Attendance approval needs an actor and timestamp");
  if (this.status?.endsWith("leave") && !this.leaveType) this.invalidate("leaveType", "A leave type is required");
  if (this.status === "not_marked" && (this.intervals.length || this.workedMinutes || this.overtimeMinutes || this.approvalStatus === "approved")) this.invalidate("status", "Not marked cannot contain worked time or be approved");
});
guardEmployeeModel(schema, "employeeAttendance");
export default mongoose.models.EmployeeAttendance || mongoose.model("EmployeeAttendance", schema);
