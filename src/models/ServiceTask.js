import mongoose from "mongoose";

// Compatible with the supplied mobile ServiceTask model and its existing collection.
const serviceTaskSchema = new mongoose.Schema({
  company: { type: mongoose.Schema.Types.ObjectId, required: true },
  booking: { type: mongoose.Schema.Types.ObjectId, ref: "Booking", required: true },
  bookingCode: { type: String, default: "" },
  type: { type: String, enum: ["pickup", "drop"], required: true },
  customerName: { type: String, default: "" },
  mobileNumber: { type: String, default: "" },
  vehicleName: { type: String, default: "" },
  vehicleNumber: { type: String, default: "" },
  address: { type: String, default: "" },
  landmark: { type: String, default: "" },
  pickupCharge: { type: Number, default: 0, min: 0 },
  dropCharge: { type: Number, default: 0, min: 0 },
  scheduledAt: { type: Date, required: true },
  status: { type: String, enum: ["pending", "assigned", "on_the_way", "reached", "completed", "cancelled"], default: "pending" },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  assignedAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  startLocation: { type: String, default: "" },
  reachedAt: { type: Date, default: null },
  reachLocation: { type: String, default: "" },
  completedAt: { type: Date, default: null },
  completeLocation: { type: String, default: "" },
  cancelledAt: { type: Date, default: null },
  cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  cancelReason: { type: String, default: "" },
}, { timestamps: true });
serviceTaskSchema.index({ booking: 1, type: 1 }, { unique: true });
serviceTaskSchema.index({ company: 1, status: 1, scheduledAt: 1 });
serviceTaskSchema.index({ assignedTo: 1, status: 1, scheduledAt: 1 });
export default mongoose.model("ServiceTask", serviceTaskSchema);
