import ServiceTask from "../models/ServiceTask.js";
import { bookingTimestamp } from "../../shared/bookingDuration.mjs";

const office = value => !value || ["office", "hub", "self", "self-pickup", "self-drop"].includes(String(value).trim().toLowerCase());
export const SERVICE_BOOKING_FIELDS = ["pickupDropRequired", "serviceType", "pickup", "drop", "fromDate", "toDate", "pickupTime", "dropTime", "customerName", "mobileNumber", "vehicleName", "vehicleNumber"];

// New/changed bookings use the mobile task rules. Never backfill during GET,
// repair ownership, edit the bill, or overwrite an assigned driver's reach time.
export async function syncBookingServiceTasks(booking, session = null) {
  if (!booking.company || booking.isDeleted || !["confirmed", "handover_pending", "vehicle_handover", "active"].includes(booking.status)) return;
  const requested = booking.pickupDropRequired || Number(booking.payment?.pickupCharge) > 0 || Number(booking.payment?.dropCharge) > 0;
  if (!requested) return;
  for (const type of ["pickup", "drop"]) {
    if (![type, "pickup_drop"].includes(booking.serviceType || "pickup_drop") || office(booking[type]?.location)) continue;
    const timestamp = bookingTimestamp(type === "pickup" ? booking.fromDate : booking.toDate, (type === "pickup" ? booking.pickupTime : booking.dropTime) || "08:00 AM");
    if (!Number.isFinite(timestamp)) continue;
    const charge = booking[type]?.charge ?? booking.payment?.[`${type}Charge`] ?? 0;
    await ServiceTask.updateOne({ booking: booking._id, type }, { $setOnInsert: {
      company: booking.company, booking: booking._id, bookingCode: booking.bookingCode || "", type,
      customerName: booking.customerName || "", mobileNumber: booking.mobileNumber || "",
      vehicleName: booking.vehicleName || "", vehicleNumber: booking.vehicleNumber || "",
      address: booking[type].location, landmark: booking[type].landmark || "", scheduledAt: new Date(timestamp),
      pickupCharge: type === "pickup" ? charge : 0, dropCharge: type === "drop" ? charge : 0, status: "pending",
      createdAt: new Date(), updatedAt: new Date(),
    } }, { upsert: true, session, timestamps: false });
  }
}
