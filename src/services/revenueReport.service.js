import mongoose from "mongoose";
import { createHash } from "node:crypto";
import Vehicle from "../models/vehicle.model.js";
import Booking from "../models/booking.model.js";
import Handover from "../models/handover.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import Maintenance from "../models/maintenance.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { revenueCalendar } from "./revenueCalendar.js";
import { createRevenueReportEngine } from "./revenueReportEngine.js";
import { revenueImportPayment } from "./revenueImportAdapters.js";

const DAY = 86400000, PAD = 7 * DAY;
const KEYS = new Set(["from", "to", "groupBy", "excludeService", "timeZone", "vehicleId", "details"]);
const validDay = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(+new Date(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

export async function prepareRevenueReport(query, user, now = new Date()) {
  for (const key of Object.keys(query)) if (!KEYS.has(key)) throw new ApiError(400, "Invalid revenue report parameter.");
  if (!validDay(query.from) || !validDay(query.to)) throw new ApiError(400, "Use valid YYYY-MM-DD revenue dates.");
  const timeZone = query.timeZone || "Asia/Kolkata";
  if (typeof timeZone !== "string" || timeZone.length > 100) throw new ApiError(400, "Invalid report time zone.");
  let calendar;
  try { calendar = revenueCalendar(timeZone); calendar.toKey(now); }
  catch { throw new ApiError(400, "Invalid report time zone."); }
  const groupBy = query.groupBy || "day", details = query.details || "none";
  if (!["day", "month", "year"].includes(groupBy) || !["none", "bookings", "payments"].includes(details)) throw new ApiError(400, "Invalid revenue report view.");
  if (query.excludeService !== undefined && !["true", "false", "1", "0"].includes(query.excludeService)) throw new ApiError(400, "Invalid service-day filter.");
  if (query.vehicleId !== undefined && (typeof query.vehicleId !== "string" || !/^[a-f\d]{24}$/i.test(query.vehicleId))) throw new ApiError(400, "Invalid report vehicle.");
  const scope = await fleetReadScope(user, "Revenue");
  const from = query.from <= query.to ? query.from : query.to, to = query.from <= query.to ? query.to : query.from;
  const today = calendar.toKey(now);
  const params = { from, to, groupBy, details, timeZone, vehicleId: query.vehicleId || null,
    excludeServiceFromTarget: ["true", "1"].includes(query.excludeService), today };
  const ownerIds = scope.records.company?.$in?.map(String).sort() || [];
  return { params, scope, calendar, now,
    scopeHash: createHash("sha256").update(JSON.stringify([Boolean(scope.records.company), ownerIds])).digest("hex"),
    maxAgeMs: Math.max(1, Math.min(to < today ? 120_000 : 30_000,
      +calendar.keyToDate(calendar.addDays(today, 1)) - +now)) };
}

const option = signal => ({ maxTimeMS: 30_000, ...(signal ? { signal } : {}) });
const aggregate = (Model, stages, signal) => Model.aggregate(stages).allowDiskUse(true).option(option(signal)).exec();
const ownerMatch = (scope, relation) => !scope.records.company ? {} :
  { $or: [scope.records, { company: null, ...relation }] };
const number = field => ({ $convert: { input: field, to: "double", onError: 0, onNull: 0 } });

// totalDays is authoritative for allocation even when it disagrees with toDate.
// This conservative indexed candidate window never uses toDate alone. Legacy
// string day counts stay candidates for the unchanged Number() coercion.
export function revenueBookingWindow(fromField, toField, daysField, lo, hi) {
  const start = { $convert: { input: `$${fromField}`, to: "date", onError: null, onNull: new Date(0) } };
  return { $and: [
    { $or: [{ [fromField]: { $lte: new Date(+hi + PAD) } }, { [fromField]: { $type: "string" } }, { [fromField]: null }] },
    { $or: [{ [fromField]: { $gte: new Date(+lo - PAD) } }, { [toField]: { $gte: new Date(+lo - PAD) } },
      { [daysField]: { $type: "string" } },
      { $expr: { $gte: [{ $add: [{ $convert: { input: start, to: "long", onError: null, onNull: null } },
        { $multiply: [{ $add: [{ $max: [number(`$${daysField}`), 0] }, 7] }, DAY] }] }, +lo] } } ] },
  ] };
}

export async function loadRevenueReport(context, signal) {
  const { params, scope, calendar, now } = context;
  signal?.throwIfAborted();
  // Catalog order and payment-link precedence intentionally use their two
  // original sorts. Sorting the link map by price could reassign legacy money.
  const [vehicles, active] = await Promise.all([
    Vehicle.find(scope.records).select("_id vehicleName vehicleNumber vehicleType category status pricePerDay createdAt images")
      .slice("images", 1).sort({ pricePerDay: 1 }).setOptions(option(signal)).lean(),
    Vehicle.find({ ...scope.records, isDeleted: false }).select("_id payments").setOptions(option(signal)).lean(),
  ]);
  const vehicleIds = vehicles.map(v => v._id), vehicleById = new Map(vehicles.map(v => [String(v._id), v]));
  const activeIds = active.map(v => v._id), activeSet = new Set(activeIds.map(String));
  const paymentToVehicle = new Map(), linkedIds = [];
  for (const vehicle of active) for (const id of vehicle.payments || []) {
    paymentToVehicle.set(String(id), String(vehicle._id));
    if (!mongoose.isValidObjectId(id)) throw new ApiError(409, "A vehicle payment link requires review.");
    linkedIds.push(new mongoose.Types.ObjectId(String(id)));
  }
  const eligibility = { $or: [...(linkedIds.length ? [{ _id: { $in: linkedIds } }] : []), { "vehicle.vehicleId": { $in: activeIds } }] };
  // A missing legacy company is accepted only through a proven scoped vehicle
  // relationship. An explicit foreign company can never use that fallback.
  const paymentScope = ownerMatch(scope, {});
  const bookingScope = ownerMatch(scope, { vehicleId: { $in: vehicleIds } });
  const walkInScope = ownerMatch(scope, { "vehicle.vehicleId": { $in: vehicleIds } });
  const lo = calendar.keyToDate(params.from), hi = calendar.keyToDate(calendar.addDays(params.to, 1));
  const selected = params.vehicleId;
  const rangedEligibility = selected ? { $and: [eligibility, { $or: [
    { _id: { $in: linkedIds.filter(id => paymentToVehicle.get(String(id)) === selected) } },
    { "vehicle.vehicleId": new mongoose.Types.ObjectId(selected) },
  ] }] } : eligibility;
  const eligiblePayment = p => paymentToVehicle.get(String(p._id)) ||
    (activeSet.has(String(p.vehicle?.vehicleId)) ? String(p.vehicle.vehicleId) : null);
  const paymentFields = { _id: 1, amount: 1, type: 1, paymentMethod: 1, paymentBreakdown: 1, upiLast4: 1,
    isCollected: 1, collectedAmount: 1, collectedPhonePe: 1, "collectionHistory.amount": 1,
    bookingId: 1, "booking.bookingAmount": 1, "customer.fullName": 1,
    "vehicle.vehicleId": 1, "vehicle.vehicleName": 1, "vehicle.vehicleNumber": 1, note: 1, createdAt: 1 };
  const walkInBase = { isDeleted: false, handoverStatus: { $ne: "cancelled" }, bookingId: null };
  const [paymentDocs, bookingDocs, walkIns, vehicleSnapshots, maintenanceDocs] = await Promise.all([
    active.length ? aggregate(PaymentHistory, [{ $match: { $and: [paymentScope, rangedEligibility, { createdAt: { $gte: lo, $lt: hi } }] } },
      { $sort: { createdAt: 1 } }, { $project: paymentFields }], signal) : [],
    aggregate(Booking, [{ $match: { $and: [bookingScope, { isDeleted: false, status: { $ne: "cancelled" } },
      ...(selected ? [{ vehicleId: new mongoose.Types.ObjectId(selected) }] : []),
      revenueBookingWindow("fromDate", "toDate", "totalDays", lo, hi)] } }, { $sort: { fromDate: 1 } },
    { $project: { _id: 1, vehicleId: 1, vehicleName: 1, vehicleNumber: 1, bookingCode: 1, customerName: 1, mobileNumber: 1,
      fromDate: 1, toDate: 1, pickupTime: 1, dropTime: 1, totalDays: 1, status: 1,
      "payment.totalAmount": 1, "payment.total": 1, "payment.bookingAmount": 1, "payment.amount": 1 } }], signal),
    aggregate(Handover, [{ $match: { $and: [walkInScope, walkInBase,
      ...(selected ? [{ "vehicle.vehicleId": new mongoose.Types.ObjectId(selected) }] : []),
      revenueBookingWindow("trip.pickupDateTime", "trip.dropDateTime", "trip.numberOfDays", lo, hi)] } }, { $sort: { createdAt: -1 } },
    { $project: { _id: 1, "vehicle.vehicleId": 1, "vehicle.vehicleName": 1, "vehicle.vehicleNumber": 1,
      "customer.fullName": 1, "customer.mobileNumber": 1, "trip.pickupDateTime": 1, "trip.dropDateTime": 1, "trip.numberOfDays": 1,
      handoverStatus: 1, "returnDetails.returnedAt": 1,
      "payment.totalAmount": 1, "payment.total": 1, "payment.bookingAmount": 1, "payment.amount": 1 } }], signal),
    // Zero-activity orphan walk-ins remain in the catalog even outside the
    // selected dates, exactly as ensureVehicle() did for the full import.
    aggregate(Handover, [{ $match: { $and: [walkInScope, walkInBase] } }, { $sort: { createdAt: -1 } },
      { $group: { _id: "$vehicle.vehicleId", vehicleName: { $first: "$vehicle.vehicleName" },
        vehicleNumber: { $first: "$vehicle.vehicleNumber" }, firstAt: { $first: "$createdAt" } } },
      { $sort: { firstAt: -1 } }], signal),
    Maintenance.find({ isDeleted: false, vehicle: { $in: selected ? vehicleIds.filter(id => String(id) === selected) : vehicleIds },
      startDate: { $lt: hi }, $or: [{ endDate: { $gt: lo } }, { completedDate: { $gt: lo } }] })
      .select("_id vehicle startDate endDate status completedDate").sort({ startDate: 1 }).setOptions(option(signal)).lean(),
  ]);
  signal?.throwIfAborted();
  const bookingIds = bookingDocs.map(b => b._id), allSnapshotIds = [...bookingIds, ...walkIns.map(h => h._id)];
  const [latestHandovers, snapshotDocs] = await Promise.all([
    bookingIds.length ? aggregate(Handover, [{ $match: { $and: [ownerMatch(scope, { bookingId: { $in: bookingIds } }),
      { bookingId: { $in: bookingIds }, isDeleted: false, handoverStatus: { $ne: "cancelled" } }] } },
    { $sort: { createdAt: -1 } }, { $group: { _id: "$bookingId", status: { $first: "$handoverStatus" }, returnedAt: { $first: "$returnDetails.returnedAt" } } }], signal) : [],
    active.length && allSnapshotIds.length ? aggregate(PaymentHistory, [{ $match: { $and: [paymentScope, eligibility,
      { bookingId: { $in: [...allSnapshotIds, ...allSnapshotIds.map(String)] }, createdAt: { $exists: true } }] } },
    // The browser picks the greatest parsed date, ignoring missing/invalid
    // dates. Explicit null retains Date(null)'s epoch compatibility.
    { $set: { snapshotAt: { $convert: { input: "$createdAt", to: "date", onError: null, onNull: new Date(0) } } } },
    { $match: { snapshotAt: { $ne: null } } }, { $sort: { snapshotAt: 1, createdAt: 1 } },
    { $group: { _id: { $toString: "$bookingId" }, amount: { $last: "$booking.bookingAmount" }, at: { $last: "$snapshotAt" } } }], signal) : [],
  ]);
  const handoverById = new Map(latestHandovers.map(h => [String(h._id), h]));
  const resolveStatus = (status, h) => !h ? status : h.status === "returned" || h.returnedAt ? "completed" : status === "completed" ? "completed" : "vehicle_handover";
  const bookings = bookingDocs.map(b => {
    const vehicle = vehicleById.get(String(b.vehicleId));
    return { ...b, vehicleId: vehicle ? String(vehicle._id) : null,
      vehicleName: vehicle?.vehicleName || b.vehicleName || "", vehicleNumber: vehicle?.vehicleNumber || b.vehicleNumber || "",
      status: resolveStatus(b.status, handoverById.get(String(b._id))) };
  });
  bookings.push(...walkIns.map(h => ({ _id: h._id, bookingCode: "", customerName: h.customer?.fullName || "",
    mobileNumber: h.customer?.mobileNumber || "", fromDate: h.trip?.pickupDateTime || null, toDate: h.trip?.dropDateTime || null,
    pickupTime: null, dropTime: null, totalDays: h.trip?.numberOfDays || 0, vehicleId: h.vehicle?.vehicleId || null,
    vehicleName: h.vehicle?.vehicleName || "", vehicleNumber: h.vehicle?.vehicleNumber || "", payment: h.payment,
    status: h.handoverStatus === "returned" || h.returnDetails?.returnedAt ? "completed" : "vehicle_handover" })));
  const payments = paymentDocs.map(p => revenueImportPayment(p, eligiblePayment(p))).filter(p => p.vehicleId && (!selected || p.vehicleId === selected));
  const maintenances = maintenanceDocs.map(m => {
    let end = m.endDate;
    if (m.status === "Completed") end = m.completedDate || (end && new Date(end) > now ? now : end);
    return { ...m, startDate: new Date(Math.max(+new Date(m.startDate), +lo)), endDate: new Date(Math.min(+new Date(end), +hi)) };
  });
  const engine = createRevenueReportEngine(params.timeZone, now);
  const data = engine.normalizeData({ vehicles: vehicles.map(v => ({ ...v, image: v.images?.[0]?.url || null })),
    payments, bookings, maintenances,
    bookingSnapshots: new Map(snapshotDocs.filter(p => Number.isFinite(+new Date(p.at))).map(p => [p._id, { at: new Date(p.at), amount: Number(p.amount) || 0 }])),
    vehicleSnapshots: vehicleSnapshots.filter(v => v._id).map(v => ({ ...v, vehicleId: String(v._id) })) });
  if (selected && !data.vehicles.some(v => v.id === selected)) throw new ApiError(404, "Revenue vehicle not found.");
  const report = engine.buildReport(data, { ...params, withDetails: params.details !== "none" });
  if (params.details === "bookings") delete report.payments;
  if (params.details === "payments") delete report.bookings;
  signal?.throwIfAborted();
  return { success: true, version: "revenue-report-v1", report, excludeService: params.excludeServiceFromTarget,
    timeZone: params.timeZone, generatedAt: now.toISOString() };
}
