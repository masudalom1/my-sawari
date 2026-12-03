import mongoose from "mongoose";
import { createHash, randomUUID } from "node:crypto";
import Handover from "../models/handover.model.js";
import Booking from "../models/booking.model.js";
import Vehicle from "../models/vehicle.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import Maintenance from "../models/maintenance.model.js";
import VehicleReturn from "../models/vehicleReturn.model.js";
import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import cloudinary from "../config/cloudinary.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { assertBookableUntil, lockVehicleAvailability } from "./vehicleAvailability.js";
import { bookingTimestamp } from "../../shared/bookingDuration.mjs";
import { rentalQuote, rentalVersion, inputAmount } from "./rentalBilling.js";
import { assertRentalTransactions, rentalTransactionCapability } from "./rentalTransactions.js";

export const isActiveRentalRequest = req => {
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  return req.query?.module === "activeRentals" && req.query?.view === "tracking" && (
    req.method === "GET" && /^\/api\/v1\/(?:handover\/(?:list|single\/[^/]+|rentals\/[^/]+(?:\/operations\/[^/]+)?)|vehicles\/available)\/?$/.test(path) ||
    req.method === "POST" && /^\/api\/v1\/handover\/rentals\/[^/]+\/quote\/?$/.test(path) ||
    req.method === "PUT" && /^\/api\/v1\/handover\/rentals\/edit\/[^/]+\/?$/.test(path));
};
export const ACTIVE_RENTAL_MATCH = { handoverStatus: "active", bookingStatus: { $in: ["confirmed", "active"] }, isDeleted: { $ne: true }, "returnDetails.returnedAt": null };
const active = ACTIVE_RENTAL_MATCH;
const validId = value => typeof value === "string" && /^[a-f\d]{24}$/i.test(value);
const channels = ["cash", "phonePe", "gpay", "razorpay"];
const fields = ["vehicleId", "dropDateTime", "extensionPrice", "fastagCharges", "securityDeposit", "extraCharges", "discountAmount", "manualDiscount", "membershipDiscount", "couponDiscount", "sawariCashUsed", "amountReceivedNow", "paymentMethod", "paymentBreakdown", "reasonForChange", "upiLast4", "requestId", "expectedVersion"];
const fail = (code, message) => { throw new ApiError(code, message); };
export async function rentalRecord(user, handoverId, session = null) {
  if (!validId(handoverId)) fail(400, "Invalid rental ID.");
  const scope = await fleetReadScope(user, "Active rental", session);
  const row = await Handover.findOne({ ...scope.records, ...active, _id: handoverId }).session(session).lean();
  if (!row) fail(404, "Active rental not found.");
  if (await VehicleReturn.exists({ handover: row._id, company: row.company }).session(session)) fail(404, "Active rental not found.");
  return { row, scope };
}

// Super Admin may view every business, but an exchange still uses the selected
// rental's business fleet. Historical staff-owned vehicles remain eligible.
export async function rentalCompanyScope(user, row, scope, session = null) {
  if (user.role !== "SUPER_ADMIN") return scope;
  let company = row.company;
  if (!company) company = (await Vehicle.findById(row.vehicle?.vehicleId).select("company").session(session).lean())?.company;
  if (!company) fail(409, "The rental company is unavailable. Review the rental before modifying it.");
  const owner = await User.findById(company).select("businessName").session(session).lean();
  if (owner?.businessName?.trim()) return fleetReadScope({ _id: company, businessName: owner.businessName }, "Active rental", session);
  return { records: { company }, users: { _id: company } };
}

async function rentalRelations(row, scope, session = null) {
  if (!validId(String(row.vehicle?.vehicleId || ""))) fail(409, "The recorded rental vehicle is unavailable.");
  const vehicle = await Vehicle.findOne({ ...scope.records, _id: row.vehicle.vehicleId, isDeleted: false }).session(session).lean();
  if (!vehicle) fail(409, "The recorded rental vehicle is unavailable for this account.");
  // company references the staff User who owns each record. Booking, Handover
  // and Vehicle can have different owners in the same authorized business.
  const booking = await Booking.findOne({ ...scope.records, ...(row.bookingId ? { _id: row.bookingId } : { handover: row._id }), isDeleted: { $ne: true } }).session(session).lean();
  if (row.bookingId && !booking) fail(409, "The associated booking is unavailable for this rental.");
  if (booking && (!["confirmed", "handover_pending", "vehicle_handover", "active"].includes(booking.status) || booking.vehicleReturn ||
    booking.handover && String(booking.handover) !== String(row._id) || String(booking.vehicleId) !== String(vehicle._id))) {
    fail(409, "The booking is no longer assigned to this active rental and vehicle. Reload the saved rental.");
  }
  return { vehicle, booking };
}

export async function rentalEditRecord(user, handoverId, session = null) {
  const { row, scope } = await rentalRecord(user, handoverId, session);
  const companyScope = await rentalCompanyScope(user, row, scope, session);
  return { row, scope: companyScope, ...(await rentalRelations(row, companyScope, session)) };
}
function changes(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "Invalid rental changes.");
  for (const [key, value] of Object.entries(input)) {
    if (!fields.includes(key) || !["string", "number"].includes(typeof value) && !["paymentBreakdown", "upiLast4"].includes(key)) fail(400, "Invalid rental change field.");
  }
  if (input.vehicleId !== undefined && !validId(input.vehicleId)) fail(400, "Invalid replacement vehicle.");
  if (input.dropDateTime !== undefined && (typeof input.dropDateTime !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input.dropDateTime) || !Number.isFinite(Date.parse(input.dropDateTime)) || new Date(`${input.dropDateTime.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== input.dropDateTime.slice(0, 10))) fail(400, "Enter a valid return timestamp including its timezone.");
  if (input.reasonForChange !== undefined && (typeof input.reasonForChange !== "string" || input.reasonForChange.trim().length > 300)) fail(400, "Reason must contain at most 300 characters.");
  return { ...input, ...(input.vehicleId ? { vehicleId: input.vehicleId.toLowerCase() } : {}) };
}
function payment(change, received) {
  const method = change.paymentMethod ?? "";
  const breakdown = Object.fromEntries(channels.map(key => [key, 0]));
  if (!["", "cash", "phonepe", "gpay", "razorpay", "mixed"].includes(method) || received > 0 && !method) fail(400, "Select a supported payment method for the amount received. Not Paid Yet requires a zero amount.");
  if (method === "mixed" || change.paymentBreakdown !== undefined) {
    let split = change.paymentBreakdown;
    if (typeof split === "string") { try { split = JSON.parse(split); } catch { fail(400, "Invalid payment breakdown."); } }
    if (split === undefined && !received) split = {};
    if (!split || typeof split !== "object" || Array.isArray(split) || Object.keys(split).some(key => !channels.includes(key))) fail(400, "Invalid payment breakdown.");
    for (const key of channels) breakdown[key] = inputAmount(split[key] ?? 0, key) / 100;
    const sum = channels.reduce((total, key) => total + Math.round(breakdown[key] * 100), 0);
    if (!Number.isSafeInteger(sum) || sum !== Math.round(received * 100)) fail(400, "Split amounts must equal the amount received.");
    if (method !== "mixed") {
      const channel = method === "phonepe" ? "phonePe" : method;
      if (channels.some(key => breakdown[key] !== (key === channel ? received : 0))) fail(400, "The payment breakdown must match the selected payment method.");
    }
  } else if (received > 0) breakdown[method === "phonepe" ? "phonePe" : method] = received;
  if (!received) return { method: null, breakdown: Object.fromEntries(channels.map(key => [key, 0])), refs: [] };
  let refs = change.upiLast4 ?? [];
  if (typeof refs === "string") { try { refs = JSON.parse(refs); } catch { refs = [refs]; } }
  if (!Array.isArray(refs)) refs = [refs];
  refs = refs.map(value => String(value).trim()).filter(Boolean);
  if (refs.length > 20 || refs.some(value => !/^\d{4}$/.test(value)) || breakdown.phonePe > 0 && !refs.length) fail(400, "Enter valid four-digit PhonePe reference numbers.");
  return { method, breakdown, refs };
}
function checkActions(change, permissions) {
  if (!permissions.edit && Object.keys(change).some(key => ["vehicleId", "dropDateTime", "extensionPrice", "fastagCharges", "securityDeposit", "extraCharges", "discountAmount", "manualDiscount", "membershipDiscount", "couponDiscount", "sawariCashUsed"].includes(key))) fail(403, "You do not have permission to modify rental terms.");
  if (change.amountReceivedNow !== undefined && inputAmount(change.amountReceivedNow, "amount received") > 0 && !permissions.collect) fail(403, "You do not have permission to collect rental payments.");
}

// Availability is checked again while holding the same vehicle lock used by
// booking creation and deactivation. The option list is only advisory.
export async function occupiedVehicles(start, end, row, scope, vehicleIds, session = null) {
  if (!vehicleIds.length) return new Set();
  const ids = vehicleIds.map(value => new mongoose.Types.ObjectId(value));
  const linkedBookingId = row.bookingId || (row._id && (await Booking.findOne({ ...scope.records, handover: row._id, isDeleted: { $ne: true } }).select("_id").session(session).lean())?._id);
  const day = 86400000;
  // Candidate vehicles are authorized before reaching this helper. Occupancy
  // belongs to the physical vehicle: the unified booking calendar can reserve
  // it under another staff/company owner. Return only busy IDs, never records.
  const bookings = await Booking.find({ vehicleId: { $in: ids }, isDeleted: { $ne: true }, status: { $nin: ["cancelled", "completed", "returned"] },
    $or: [{ fromDate: { $lte: new Date(end + day) }, toDate: { $gte: new Date(start - day) } }, { fromDate: null }, { toDate: null }],
    ...(linkedBookingId ? { _id: { $ne: linkedBookingId } } : {}) })
    .select("vehicleId fromDate toDate pickupTime dropTime").session(session).lean();
  const rentals = await Handover.find({ ...active, ...(row._id ? { _id: { $ne: row._id } } : {}), "vehicle.vehicleId": { $in: ids }, $or: [{ "trip.pickupDateTime": { $lt: new Date(end) } }, { "trip.pickupDateTime": null }] }).select("vehicle.vehicleId trip").session(session).lean();
  // Same open-period overlap rule used by booking creation/edits. A job still
  // In Progress also blocks an overdue period until maintenance is completed.
  const maintenance = await Maintenance.find({ vehicle: { $in: ids }, isDeleted: { $ne: true }, status: { $nin: ["Completed", "Cancelled"] },
    $or: [{ startDate: { $lt: new Date(end) }, endDate: { $gt: new Date(start) } }, { status: "In Progress", startDate: { $lt: new Date(end) } }, { startDate: null }, { endDate: null }] })
    .select("vehicle").session(session).lean();
  const busy = new Set();
  for (const job of maintenance) busy.add(String(job.vehicle));
  for (const booking of bookings) {
    const from = bookingTimestamp(booking.fromDate, booking.pickupTime || "08:00 AM"), to = bookingTimestamp(booking.toDate, booking.dropTime || "08:00 AM");
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < end && to > start) busy.add(String(booking.vehicleId));
  }
  const now = Date.now();
  for (const rental of rentals) {
    const from = new Date(rental.trip?.pickupDateTime).getTime(), to = new Date(rental.trip?.dropDateTime).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < end && (to > start || to <= now && from <= now)) busy.add(String(rental.vehicle?.vehicleId));
  }
  return busy;
}

export async function rentalEditor(user, handoverId, query, permissions) {
  const allowed = new Set(["view", "module", "preview", ...fields]);
  if (Object.entries(query).some(([key, value]) => !allowed.has(key) || typeof value !== "string")) fail(400, "Invalid rental query.");
  const input = Object.fromEntries(Object.entries(query).filter(([key]) => fields.includes(key)));
  return rentalProposal(user, handoverId, input, permissions);
}

export async function quoteRental(user, handoverId, input, query, permissions) {
  if (Object.entries(query).some(([key, value]) => !["view", "module"].includes(key) || typeof value !== "string")) fail(400, "Invalid rental quote query.");
  return rentalProposal(user, handoverId, input, permissions);
}

async function rentalProposal(user, handoverId, input, permissions) {
  const { row, scope, vehicle, booking } = await rentalEditRecord(user, handoverId);
  const change = changes(input); checkActions(change, permissions);
  if (change.expectedVersion !== undefined && change.expectedVersion !== rentalVersion(row)) fail(409, "This rental changed. Reload the saved rental before continuing.");
  const quote = rentalQuote(row, change); payment(change, quote.receivedNow);
  if (quote.receivedNow > 0 && !booking) fail(409, "The associated booking is unavailable. Payment cannot be safely recorded.");
  const targetId = change.vehicleId || String(vehicle._id), exchanging = targetId !== String(vehicle._id);
  if (exchanging || quote.changed) {
    const target = exchanging ? await Vehicle.findOne({ ...scope.records, _id: targetId, isDeleted: false }).lean() : vehicle;
    if (!target || !["available", "rent"].includes(target.status) || target.maintenance?.required || target.maintenance?.currentMaintenance) fail(409, "The vehicle is unavailable or under maintenance.");
    const end = new Date(quote.dropAt).getTime(), start = exchanging ? Math.max(Date.now(), new Date(quote.pickupAt).getTime()) : new Date(quote.pickupAt).getTime();
    assertBookableUntil(target, new Date(end));
    if (end <= start) fail(400, "Vehicle exchange requires a future return time.");
    if ((await occupiedVehicles(start, end, row, scope, [targetId])).has(targetId)) fail(409, "The selected vehicle has another booking, active rental or maintenance during this period.");
  }
  const transactions = await rentalTransactionCapability();
  return { success: true, data: { id: String(row._id), version: rentalVersion(row), quote,
    customer: { name: row.customer?.fullName || null, mobileNumber: row.customer?.mobileNumber || null },
    booking: { id: booking ? String(booking._id) : null, reference: booking?.bookingCode || null },
    vehicle: { id: String(row.vehicle?.vehicleId || ""), name: row.vehicle?.vehicleName || null, number: row.vehicle?.vehicleNumber || null, category: vehicle.category || null,
      handoverKm: Number.isFinite(row.vehicle?.handoverKm) ? row.vehicle.handoverKm : null },
    permissions, benefitsReadOnly: true, transactions } };
}

// Recover a lost response even if the rental was subsequently returned. Only
// operation metadata is exposed, through the same authorized company boundary.
export async function rentalOperationStatus(user, handoverId, key) {
  if (!validId(handoverId) || !/^[a-z\d_-]{16,100}$/i.test(key)) fail(400, "Invalid rental operation.");
  const scope = await fleetReadScope(user, "Active rental");
  const row = await Handover.findOne({ ...scope.records, _id: handoverId }).select("company updatedAt rentalRevision rentalRequests").read("primary").readConcern("majority").lean();
  if (!row) fail(404, "Rental operation is unavailable for this account.");
  const applied = row.rentalRequests?.some(request => request.key === key) || await PaymentHistory.exists({ company: row.company, handoverId: row._id, "rentalOperation.key": key }).read("primary").readConcern("majority");
  return { success: true, data: { id: String(row._id), requestId: key, state: applied ? "applied" : "not_confirmed", version: rentalVersion(row) } };
}

export async function rentalVehicles(user, query) {
  if (Object.entries(query).some(([key, value]) => !["view", "module", "handoverId", "dropDateTime", "search", "page", "limit"].includes(key) || typeof value !== "string")) fail(400, "Invalid replacement vehicle query.");
  const { row, scope } = await rentalEditRecord(user, query.handoverId);
  const page = query.page ?? "1", limit = query.limit ?? "25", search = (query.search || "").trim();
  if (!/^[1-9]\d{0,4}$/.test(page) || !["25", "50"].includes(limit) || search.length > 100) fail(400, "Invalid vehicle search or pagination.");
  const { dropAt } = rentalQuote(row, changes(query.dropDateTime ? { dropDateTime: query.dropDateTime } : {}));
  const end = new Date(dropAt).getTime(), start = Math.max(Date.now(), new Date(row.trip.pickupDateTime).getTime());
  if (end <= start) fail(400, "Choose a future return time before selecting a replacement vehicle.");
  const regex = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = { ...scope.records, isDeleted: false, status: { $in: ["available", "rent"] }, "maintenance.required": { $ne: true }, "maintenance.currentMaintenance": null,
    ...(search ? { $or: ["vehicleName", "vehicleNumber", "manufacturer", "model"].map(key => ({ [key]: { $regex: regex, $options: "i" } })) } : {}) };
  // Apply the established deactivation helper before count/pagination.
  const vehicles = await Vehicle.find(match).select("vehicleName vehicleNumber category manufacturer model variant fuelType transmission seatingCapacity pricePerDay deactivation").sort({ vehicleName: 1, _id: 1 }).lean();
  const busy = await occupiedVehicles(start, end, row, scope, vehicles.map(vehicle => String(vehicle._id)));
  const eligible = vehicles.filter(vehicle => { if (busy.has(String(vehicle._id))) return false; try { assertBookableUntil(vehicle, new Date(end)); return true; } catch { return false; } });
  const total = eligible.length, size = Number(limit), current = Number(page);
  return { success: true, data: eligible.slice((current - 1) * size, current * size).map(v => ({ id: String(v._id), name: v.vehicleName, number: v.vehicleNumber, category: v.category,
    manufacturer: v.manufacturer || null, model: v.model || null, variant: v.variant || null, fuelType: v.fuelType || null, transmission: v.transmission || null, seatingCapacity: Number.isFinite(v.seatingCapacity) ? v.seatingCapacity : null })), pagination: { page: current, limit: size, total, hasMore: current * size < total } };
}

export async function discardRentalUploads(files) {
  const uploaded = Object.values(files || {}).flat();
  await Promise.allSettled(uploaded.map(file => file.filename ? cloudinary.uploader.destroy(file.filename) : Promise.resolve()));
}

export async function commitRental(user, handoverId, input, files, permissions, website = false, transactionSession = null) {
  const change = changes(input); checkActions(change, permissions);
  if ((website || Number(change.amountReceivedNow) > 0) && (!change.expectedVersion || !change.requestId)) fail(400, "A rental version and stable request ID are required. Reload the rental before collecting payment.");
  const key = change.requestId || randomUUID();
  if (typeof key !== "string" || !/^[a-z\d_-]{16,100}$/i.test(key)) fail(400, "Invalid rental request ID.");
  const fingerprint = Object.fromEntries(Object.entries(change).filter(([key]) => !["requestId", "expectedVersion"].includes(key)).sort(([a], [b]) => a.localeCompare(b)));
  const hash = createHash("sha256").update(JSON.stringify(fingerprint)).digest("hex");
  let result;
  if (!transactionSession) await assertRentalTransactions();
  else if (!transactionSession.inTransaction()) fail(500, "Rental changes require an active database transaction.");
  const matched = update => { if (update.matchedCount !== 1) fail(409, "A required rental record changed. Reload the saved rental before continuing."); };
  try {
    const save = async session => {
    // Check durable replay metadata before active eligibility, so a retry after
    // a return cannot collect again or falsely report that a saved update failed.
    const authorizedScope = await fleetReadScope(user, "Active rental", session);
    const recorded = await Handover.findOne({ ...authorizedScope.records, _id: handoverId }).session(session).lean();
    const previous = recorded?.rentalRequests?.find(request => request.key === key) || (recorded && (await PaymentHistory.findOne({ company: recorded.company, handoverId: recorded._id, "rentalOperation.key": key }).select("rentalOperation").session(session).lean())?.rentalOperation);
    if (previous) {
      if (previous.hash !== hash) fail(409, "This request ID was already used for different rental changes.");
      result = { row: recorded, replayed: true }; return;
    }
    const { row } = await rentalRecord(user, handoverId, session);
    const scope = await rentalCompanyScope(user, row, authorizedScope, session);
    if (change.expectedVersion && change.expectedVersion !== rentalVersion(row)) fail(409, "This rental changed. Reload the saved rental before saving.");
    const targetId = change.vehicleId || String(row.vehicle?.vehicleId || ""), oldId = String(row.vehicle?.vehicleId || "");
    if (!validId(targetId) || !validId(oldId)) fail(409, "The recorded rental vehicle is unavailable.");
    const exchanging = targetId.toLowerCase() !== oldId.toLowerCase();
    const drop = new Date(change.dropDateTime ?? row.trip?.dropDateTime);
    if (!Number.isFinite(drop.getTime())) fail(400, "Invalid return time.");
    const intervalChanged = exchanging || drop.getTime() !== new Date(row.trip?.dropDateTime).getTime();
    let target;
    for (const vehicleId of [...new Set([targetId, oldId])].sort()) {
      const vehicle = await Vehicle.findOne({ ...scope.records, _id: vehicleId, isDeleted: false }).session(session).lean();
      if (!vehicle) fail(409, "A rental vehicle is unavailable for this account.");
      const locked = await lockVehicleAvailability(vehicleId, session);
      if (!locked) fail(409, "The rental vehicle is unavailable.");
      if (vehicleId.toLowerCase() === targetId.toLowerCase()) { target = vehicle; if (intervalChanged) assertBookableUntil(locked, drop); }
    }
    const { booking } = await rentalRelations(row, scope, session);
    const quote = rentalQuote(row, change), received = payment(change, quote.receivedNow);
    if (intervalChanged && (!["available", "rent"].includes(target.status) || target.maintenance?.required || target.maintenance?.currentMaintenance)) fail(409, "The vehicle is unavailable or under maintenance.");
    if (exchanging || quote.changed) {
      const start = exchanging ? Math.max(Date.now(), new Date(quote.pickupAt).getTime()) : new Date(quote.pickupAt).getTime();
      if (exchanging && drop.getTime() <= start) fail(400, "Vehicle exchange requires a future return time.");
      if ((await occupiedVehicles(start, drop.getTime(), row, scope, [targetId], session)).has(targetId)) fail(409, "The selected vehicle has another booking, active rental or maintenance during this period.");
    }
    if (quote.receivedNow > 0 && !booking) fail(409, "The associated booking is unavailable. Payment cannot be safely recorded.");
    if (!quote.changed && !quote.financialChanged && !exchanging && quote.receivedNow === 0 && !Object.keys(files || {}).length) {
      result = { row, quote, replayed: false, unchanged: true }; return;
    }
    const now = new Date(), reason = change.reasonForChange?.trim() || "";
    if (website && !reason) fail(400, "Enter a reason for this rental update.");
    const set = { "trip.dropDateTime": new Date(quote.dropAt), "trip.numberOfDays": quote.days, ...Object.fromEntries(Object.entries(quote.bill).map(([key, value]) => [`payment.billSummary.${key}`, value])),
      "payment.totalFare": quote.bill.totalFare, "payment.fastTagPayableAmount": quote.bill.fastTagPayable, "payment.securityDeposit": quote.bill.securityDeposit, "payment.extraCharges": quote.bill.extraCharges,
      "payment.discountAmount": quote.bill.discountAmount, "payment.totalAmount": quote.bill.totalAmount, "payment.amountReceivedNow": quote.bill.amountReceivedNow,
      "payment.bookingAmountPaid": quote.bill.bookingAmountPaid, "payment.refundedAmount": quote.bill.refundedAmount, "payment.refundDue": quote.bill.refundDue,
      "payment.balanceAmount": quote.bill.balanceAmount, "payment.paymentStatus": quote.paymentStatus, updatedAt: now,
      rentalRevision: (row.rentalRevision || 0) + 1 };
    // Keep the original handover notes intact. The operation already provides
    // a bounded audit record, alongside any bill, exchange or payment history.
    const push = { rentalRequests: { $each: [{ key, hash, at: now, reason, createdBy: user._id }], $slice: -100 } };
    if (quote.changed) push.extensionBills = { billNumber: (row.extensionBills || []).reduce((max, bill) => Math.max(max, bill.billNumber || 0), 0) + 1, billType: quote.type,
      previousDropDateTime: new Date(quote.previousDropAt), newDropDateTime: new Date(quote.dropAt), previousNumberOfDays: quote.previousDays, newNumberOfDays: quote.days,
      extraDays: quote.days - quote.previousDays, extensionAmount: quote.adjustment, amountCollected: quote.receivedNow, amountRefunded: 0, paymentBreakdown: received.breakdown,
      totalFareAfterThisBill: quote.bill.totalFare, reason, createdBy: user._id, createdAt: now };
    if (exchanging) {
      const required = ["vehicleFront", "vehicleRear", "vehicleLeft", "vehicleRight"];
      if (required.some(key => !files?.[key]?.[0])) fail(400, "All four vehicle exchange photos are required.");
      const images = Object.fromEntries([...required, "additional"].map(key => [key, files?.[key]?.[0]?.path || files?.[key]?.[0]?.secure_url || files?.[key]?.[0]?.url || ""]));
      if (required.some(key => !/^https:\/\//.test(images[key]))) fail(400, "Vehicle exchange photos could not be stored.");
      const oldVehicle = { vehicleId: row.vehicle.vehicleId, vehicleName: row.vehicle.vehicleName, vehicleNumber: row.vehicle.vehicleNumber };
      const newVehicle = { vehicleId: target._id, vehicleName: target.vehicleName, vehicleNumber: target.vehicleNumber };
      push.vehicleHistory = { oldVehicle, newVehicle, exchangeImages: images, changedBy: user._id, changedAt: now, reason };
      set["vehicle.vehicleId"] = target._id; set["vehicle.vehicleName"] = target.vehicleName; set["vehicle.vehicleNumber"] = target.vehicleNumber; set["vehicle.vehicleColor"] = target.color || "";
      const stillRented = await Handover.exists({ ...scope.records, ...active, _id: { $ne: row._id }, "vehicle.vehicleId": oldId }).session(session);
      const previousVehicle = await Vehicle.findOne({ ...scope.records, _id: oldId }).select("status maintenance").session(session).lean();
      const releasedStatus = stillRented ? "rent" : previousVehicle.status === "service" || previousVehicle.maintenance?.required || previousVehicle.maintenance?.currentMaintenance ? "service" : "available";
      matched(await Vehicle.updateOne({ ...scope.records, _id: oldId }, { $set: { status: releasedStatus } }, { session }));
      matched(await Vehicle.updateOne({ ...scope.records, _id: targetId }, { $set: { status: "rent" } }, { session }));
      if (booking) matched(await Booking.updateOne({ _id: booking._id, company: booking.company }, { $push: { vehicleHistory: { fromVehicle: oldVehicle, toVehicle: newVehicle, changedBy: user._id, changedAt: now, note: reason } } }, { session }));
    } else if (Object.keys(files || {}).length) fail(400, "Exchange photos require a replacement vehicle.");
    if (quote.receivedNow > 0) {
      set["payment.paymentMethod"] = received.method;
      const breakdown = row.payment?.paymentBreakdown || {};
      for (const channel of channels) {
        if (breakdown[channel] != null && (typeof breakdown[channel] !== "number" || !Number.isFinite(breakdown[channel]) || breakdown[channel] < 0)) fail(409, "The recorded payment breakdown requires review.");
        const channelTotal = Math.round((breakdown[channel] || 0) * 100) + Math.round(received.breakdown[channel] * 100);
        if (!Number.isSafeInteger(channelTotal)) fail(409, "The cumulative payment breakdown requires review.");
        set[`payment.paymentBreakdown.${channel}`] = channelTotal / 100;
      }
      const [receipt] = await PaymentHistory.create([{ company: row.company, bookingId: booking._id, handoverId: row._id, rentalOperation: { key, hash },
        customer: { fullName: row.customer?.fullName || "", mobileNumber: row.customer?.mobileNumber || "" },
        vehicle: { vehicleId: target._id, vehicleName: exchanging ? target.vehicleName : row.vehicle?.vehicleName, vehicleNumber: exchanging ? target.vehicleNumber : row.vehicle?.vehicleNumber },
        booking: { fromDate: new Date(quote.pickupAt), toDate: new Date(quote.dropAt), bookingAmount: quote.bill.totalAmount },
        amount: quote.receivedNow, paymentMethod: received.method, paymentBreakdown: received.breakdown, upiLast4: received.refs, paymentDate: now,
        type: quote.changed ? "extension" : "rental", note: reason || "Rental payment received", createdBy: user._id }], { session });
      if (!receipt?._id) fail(500, "Required payment recording failed.");
      matched(await Vehicle.updateOne({ ...scope.records, _id: target._id }, { $addToSet: { payments: receipt._id } }, { session }));
    }
    if (booking && (quote.changed || quote.financialChanged || exchanging)) {
      const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(drop);
      const time = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true }).format(drop);
      const grossEstimate = Math.round((quote.bill.totalFare + quote.bill.pickupCharge + quote.bill.dropCharge + quote.bill.fastTagPayable) * 100) / 100;
      const aliases = Object.fromEntries([["quotationAmount", grossEstimate], ["discountAmount", quote.bill.discountAmount], ["securityDeposit", quote.bill.securityDeposit], ["fastagBalance", quote.bill.fastTagPayable]].filter(([key]) => booking[key] !== undefined));
      // Booking keeps its existing gross estimate convention. Actual settled
      // billing remains the linked Handover's authoritative billSummary.
      matched(await Booking.updateOne({ _id: booking._id, company: booking.company }, { $set: { ...aliases, toDate: new Date(`${parts}T00:00:00Z`), dropTime: time, totalDays: quote.days,
        vehicleId: target._id, vehicleName: exchanging ? target.vehicleName : row.vehicle.vehicleName, vehicleNumber: exchanging ? target.vehicleNumber : row.vehicle.vehicleNumber, vehicleColor: exchanging ? target.color : row.vehicle.vehicleColor,
        "payment.vehicleRent": quote.bill.totalFare, "payment.fastagAmount": quote.bill.fastTagPayable, "payment.securityDeposit": quote.bill.securityDeposit,
        "payment.discountAmount": quote.bill.discountAmount, "payment.manualDiscount": quote.bill.manualDiscount,
        "payment.totalAmount": grossEstimate,
        "payment.balanceAmount": Math.max(0, Math.round((grossEstimate - quote.bill.discountAmount - (booking.payment?.bookingAmountPaid || 0)) * 100) / 100),
      } }, { session }));
    }
    const updated = await Handover.updateOne({ ...scope.records, ...active, _id: row._id }, { $set: set, $push: push }, { session, strict: false });
    if (updated.matchedCount !== 1) fail(409, "This rental is no longer active or available for your account.");
    result = { row: await Handover.findOne({ ...scope.records, _id: row._id }).session(session).lean(), quote, replayed: false };
    };
    // Extension approval owns the encompassing transaction, including its
    // request decision. The registered Modify Rental route still owns its own.
    if (transactionSession) await save(transactionSession);
    else await Handover.db.transaction(save, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
  } catch (error) {
    // Unknown commit results must be reconciled using the original key. Keep
    // exchange uploads intact: a committed rental may already reference them.
    if (error.hasErrorLabel?.("UnknownTransactionCommitResult") || ["MongoNetworkError", "MongoNetworkTimeoutError"].includes(error.name)) error.rentalOutcomeUnknown = true;
    throw error;
  }
  if (result.replayed) await discardRentalUploads(files);
  return result;
}
