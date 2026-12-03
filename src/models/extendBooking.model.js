import mongoose from "mongoose";

// Shared customer/operations model supplied for this integration. Keep its
// explicit collection and historical accepted/declined status values.
const extendBookingSchema = new mongoose.Schema({
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: "Booking", required: true, index: true },
  handoverId: { type: mongoose.Schema.Types.ObjectId, ref: "Handover" },
  vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: "Vehicle" },
  customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", required: true },
  mobileNumber: String,
  additionalDays: Number,
  newToDate: Date,
  additionalAmount: Number,
  // The supplied controller writes these fields, but its supplied schema
  // omitted them. Optional additions retain future customer-app submissions.
  requestedDropDate: Date,
  requestedDropTime: String,
  status: { type: String, enum: ["pending", "approved", "rejected", "declined", "accepted"], default: "pending" },
  rejectReason: { type: String, default: "" },
  reason: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
  processedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  processedAt: Date,
  approval: {
    type: new mongoose.Schema({
      previousReturnAt: Date, newReturnAt: Date, additionalAmount: Number,
      previousDays: Number, newDays: Number, previousTotalBill: Number, newTotalBill: Number,
      handoverId: { type: mongoose.Schema.Types.ObjectId, ref: "Handover" },
    }, { _id: false }),
    default: undefined,
  },
}, { timestamps: true });

export default mongoose.model("ExtendBooking", extendBookingSchema, "extend_booking");
