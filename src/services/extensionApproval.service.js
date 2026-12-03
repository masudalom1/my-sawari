import ExtendBooking from "../models/extendBooking.model.js";
import Booking from "../models/booking.model.js";
import Handover from "../models/handover.model.js";
import Vehicle from "../models/vehicle.model.js";
import VehicleReturn from "../models/vehicleReturn.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { rentalCompanyScope, occupiedVehicles, commitRental } from "./activeRental.service.js";
import { inputAmount, rentalVersion } from "./rentalBilling.js";
import { assertRentalTransactions } from "./rentalTransactions.js";
import { assertBookableUntil, lockVehicleAvailability } from "./vehicleAvailability.js";
import { prepareBookingFareEdit, applyBookingFareEdit } from "./bookingFareEdit.js";
import { bookingDuration, bookingTimestamp } from "../../shared/bookingDuration.mjs";

const fail = message => { throw new ApiError(409, message); };
const same = (a, b) => a && b && String(a) === String(b);
const day = value => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
const clock = value => new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true }).format(value);

function requestedReturn(request) {
  const saved = request.requestedDropDate ?? request.newToDate;
  if (!(saved instanceof Date) || !Number.isFinite(+saved)) fail("The requested return date is missing or invalid. Correct the request before approval.");
  // Customer date pickers may serialize IST midnight as the prior UTC day.
  // Resolve the displayed IST calendar day before combining the stored clock.
  // Legacy newToDate without a separate time already holds the full instant.
  const result = request.requestedDropTime
    ? new Date(bookingTimestamp(day(saved), request.requestedDropTime)) : saved;
  if (!Number.isFinite(+result)) fail("The requested return time is invalid. Correct the request before approval.");
  return result;
}

async function extendBeforeHandover(booking, request, drop, amount, scope, session) {
  if (!["confirmed", "handover_pending"].includes(booking.status) || booking.handover) fail("Only confirmed bookings awaiting handover can be extended without an active rental.");
  const vehicle = await Vehicle.findOne({ ...scope.records, _id: booking.vehicleId, isDeleted: false }).session(session).lean();
  if (!vehicle) fail("The booked vehicle is unavailable for this business.");
  const locked = await lockVehicleAvailability(vehicle._id, session);
  if (!locked) fail("The booked vehicle is unavailable.");
  assertBookableUntil(locked, drop);
  if (!["available", "rent"].includes(vehicle.status) || vehicle.maintenance?.required || vehicle.maintenance?.currentMaintenance) fail("The vehicle is unavailable or under maintenance.");
  const start = bookingTimestamp(booking.fromDate, booking.pickupTime);
  if (!Number.isFinite(start)) fail("The saved pickup time is unavailable. Review the booking before approval.");
  if ((await occupiedVehicles(start, +drop, { bookingId: booking._id }, scope, [String(vehicle._id)], session)).size) fail("The vehicle has another booking, active rental or maintenance during this period.");
  const duration = bookingDuration({ fromDate: booking.fromDate.toISOString().slice(0, 10), toDate: day(drop), pickupTime: booking.pickupTime, dropTime: clock(drop), flexibleTime: booking.flexibleTime ?? true });
  if (!duration) fail("The requested extension has an invalid rental duration.");
  for (const key of ["vehicleRent", "totalAmount"]) {
    if (booking.$isDefault(`payment.${key}`) || !Number.isFinite(booking.payment?.[key]) || booking.payment[key] < 0) fail("The saved booking fare is unavailable. Review the booking before approval.");
  }
  const previousTotal = booking.payment.totalAmount, previousDays = booking.totalDays;
  const originalFare = prepareBookingFareEdit(booking);
  // The employee approves this recorded charge; neither a client-supplied
  // amount nor today's vehicle price can reprice the original booking.
  booking.payment.vehicleRent = (inputAmount(booking.payment.vehicleRent, "saved vehicle rent") + inputAmount(amount, "extension charge")) / 100;
  booking.toDate = new Date(`${day(drop)}T00:00:00.000Z`);
  booking.dropTime = clock(drop); booking.totalDays = duration.days;
  applyBookingFareEdit(booking, originalFare);
  if (!Number.isSafeInteger(Math.round(booking.payment.totalAmount * 100))) fail("The updated booking amount is too large.");
  await booking.save({ session });
  return { previousDays, newDays: duration.days, previousTotalBill: previousTotal, newTotalBill: booking.payment.totalAmount };
}

export async function approveExtension(user, requestId) {
  if (typeof requestId !== "string" || !/^[a-f\d]{24}$/i.test(requestId)) throw new ApiError(400, "Invalid extension request ID.");
  await assertRentalTransactions();
  let updated;
  await Booking.db.transaction(async session => {
    const access = await fleetReadScope(user, "Extension requests", session);
    const request = await ExtendBooking.findById(requestId).session(session).lean();
    const booking = request && await Booking.findOne({ ...access.records, _id: request.bookingId, isDeleted: { $ne: true } }).session(session);
    if (!booking) throw new ApiError(404, "Extension request or linked booking is unavailable for your account.");
    if (request.status !== "pending") fail("This request has already been processed.");
    if (!["confirmed", "handover_pending", "vehicle_handover", "active"].includes(booking.status) || booking.vehicleReturn) fail("The booking is cancelled, returned, a draft or no longer eligible for extension.");
    const scope = await rentalCompanyScope(user, { company: booking.company }, access, session);
    if (request.handoverId && booking.handover && !same(request.handoverId, booking.handover)) fail("The request no longer matches the booking's handover. Review it before approval.");
    const handoverId = request.handoverId || booking.handover;
    const candidates = await Handover.find({ ...scope.records, ...(handoverId ? { _id: handoverId } : { bookingId: booking._id, isDeleted: { $ne: true } }) }).limit(2).session(session).lean();
    if (candidates.length > 1) fail("Multiple handovers reference this booking. Review the relationship before approval.");
    const handover = candidates[0];
    if (handoverId && !handover) fail("The associated handover is unavailable for this business.");
    if (handover && (handover.bookingId ? !same(handover.bookingId, booking._id) : !same(booking.handover, handover._id))) fail("The request's handover does not belong to this booking.");
    if (handover && (handover.isDeleted || handover.handoverStatus !== "active" || !["confirmed", "active"].includes(handover.bookingStatus) || handover.returnDetails?.returnedAt || await VehicleReturn.exists({ handover: handover._id }).session(session))) fail("The linked handover is a draft, returned, cancelled or no longer active. Complete or correct the handover before approval.");
    const vehicleId = handover?.vehicle?.vehicleId || booking.vehicleId;
    if (request.vehicleId && !same(request.vehicleId, vehicleId)) fail("The rental vehicle changed after this request was submitted. Review the extension before approval.");
    const drop = requestedReturn(request);
    const previousReturn = handover ? new Date(handover.trip?.dropDateTime) : new Date(bookingTimestamp(booking.toDate, booking.dropTime));
    if (!Number.isFinite(+previousReturn) || drop <= previousReturn) fail("The requested return must be later than the current scheduled return. No extension was applied.");
    if (typeof request.additionalAmount !== "number" || !Number.isFinite(request.additionalAmount) || request.additionalAmount < 0) fail("The extension charge was not recorded. Confirm the charge on the request before approval.");
    const amount = inputAmount(request.additionalAmount, "extension charge") / 100;
    let bill;
    if (handover) {
      const result = await commitRental(user, String(handover._id), {
        dropDateTime: drop.toISOString(), extensionPrice: amount, amountReceivedNow: 0, paymentMethod: "",
        reasonForChange: `Extension request ${requestId}: ${request.reason || "Customer requested an extension"}`.slice(0, 300),
        requestId: `extension_${requestId}`, expectedVersion: rentalVersion(handover),
      }, {}, { edit: true, collect: false }, true, session);
      if (result.replayed || !result.quote?.changed) fail("This extension was already applied. Refresh the saved booking.");
      bill = { previousDays: result.quote.previousDays, newDays: result.quote.days, previousTotalBill: result.quote.previousTotalBill, newTotalBill: result.quote.updatedTotalBill, handoverId: handover._id };
    } else bill = await extendBeforeHandover(booking, request, drop, amount, scope, session);
    updated = await ExtendBooking.findOneAndUpdate({ _id: request._id, bookingId: booking._id, status: "pending" }, { $set: {
      status: "approved", rejectReason: "", processedBy: user._id, processedAt: new Date(),
      approval: { previousReturnAt: previousReturn, newReturnAt: drop, additionalAmount: amount, ...bill },
    } }, { session, returnDocument: "after", runValidators: true }).lean();
    if (!updated) fail("This request has already been processed.");
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
  return updated;
}
