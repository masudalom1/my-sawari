import mongoose from "mongoose";
import ExtendBooking from "../models/extendBooking.model.js";
import Booking from "../models/booking.model.js";
import Handover from "../models/handover.model.js";
import Vehicle from "../models/vehicle.model.js";
import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { parseIndiaDate } from "../utils/indiaDateRange.js";
import { approveExtension } from "./extensionApproval.service.js";

const text = v => typeof v === "string" && v.trim() ? v.trim() : null;
const number = v => typeof v === "number" && Number.isFinite(v) ? v : null;
const date = v => v instanceof Date && Number.isFinite(v.getTime()) ? v.toISOString() : null;
const id = v => v && /^[a-f\d]{24}$/i.test(String(v)) ? String(v) : null;
const oid = v => new mongoose.Types.ObjectId(v);
const literal = v => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const statuses = { all: null, pending: ["pending"], approved: ["approved", "accepted"], rejected: ["rejected", "declined"] };
const sorts = { newest: { createdAt: -1, _id: -1 }, oldest: { createdAt: 1, _id: 1 }, requestedReturn: { _requested: 1, _id: 1 } };

function filters(query) {
  const integer = (key, fallback, max) => {
    if (query[key] === undefined || query[key] === "") return fallback;
    if (!/^\d+$/.test(String(query[key])) || +query[key] < 1 || +query[key] > max) throw new ApiError(400, `Invalid ${key}.`);
    return +query[key];
  };
  const status = query.status || "pending", sort = query.sort || "newest", category = query.vehicleCategory || "all";
  if (!Object.hasOwn(statuses, status) || !Object.hasOwn(sorts, sort) || !["all", "car", "bike"].includes(category)) throw new ApiError(400, "Invalid extension request filters.");
  if (query.search !== undefined && (typeof query.search !== "string" || query.search.length > 100)) throw new ApiError(400, "Search must contain at most 100 characters.");
  const start = query.fromDate ? parseIndiaDate(query.fromDate, "From date") : null;
  const end = query.toDate ? parseIndiaDate(query.toDate, "To date") : null;
  if (start && end && start > end) throw new ApiError(400, "From date must be before or equal to to date.");
  return { page: integer("page", 1, 100000), limit: integer("limit", 20, 100), status, sort, category, search: query.search?.trim(), start, end };
}

// ExtendBooking has no company field. Only the linked Booking proves tenant
// ownership; a customer, employee or vehicle reference cannot grant access.
function bookingRelationship(scope, admin) {
  return [
    { $lookup: { from: Booking.collection.name, localField: "bookingId", foreignField: "_id", as: "_booking", pipeline: [
      { $match: scope.records }, { $project: { company: 1, bookingCode: 1, customerName: 1, mobileNumber: 1, vehicleId: 1, vehicleName: 1, vehicleNumber: 1, vehicleColor: 1, fromDate: 1, toDate: 1, dropTime: 1, status: 1, isDeleted: 1, handover: 1 } },
    ] } },
    ...(!admin ? [{ $match: { "_booking.0": { $exists: true } } }] : []),
    { $set: { _booking: { $arrayElemAt: ["$_booking", 0] } } },
  ];
}

function rentalRelationships(scope) {
  return [
    { $lookup: { from: Handover.collection.name, let: { handover: { $ifNull: ["$handoverId", "$_booking.handover"] }, booking: "$bookingId", bookingHandover: "$_booking.handover" }, as: "_handover", pipeline: [
      { $match: { ...scope.records, $expr: { $and: [{ $eq: ["$_id", "$$handover"] }, { $or: [
        { $eq: ["$bookingId", "$$booking"] },
        // Historical handovers can omit bookingId. Only the Booking's
        // explicit back-reference establishes that missing relationship.
        { $and: [{ $eq: [{ $ifNull: ["$bookingId", null] }, null] }, { $eq: ["$_id", "$$bookingHandover"] }] },
      ] }] } } },
      { $project: { customer: { fullName: 1, mobileNumber: 1 }, vehicle: { vehicleId: 1, vehicleName: 1, vehicleNumber: 1, vehicleColor: 1 }, trip: { pickupDateTime: 1, dropDateTime: 1, numberOfDays: 1 }, handoverStatus: 1, isDeleted: 1 } },
    ] } },
    { $set: { _handover: { $arrayElemAt: ["$_handover", 0] } } },
    { $lookup: { from: Vehicle.collection.name, let: { vehicle: { $ifNull: ["$_handover.vehicle.vehicleId", { $ifNull: ["$vehicleId", "$_booking.vehicleId"] }] } }, as: "_vehicle", pipeline: [
      { $match: { ...scope.records, $expr: { $eq: ["$_id", "$$vehicle"] } } },
      { $project: { vehicleName: 1, vehicleNumber: 1, color: 1, category: 1, vehicleType: 1, pricePerDay: 1, images: { $slice: ["$images", 1] } } },
    ] } },
    { $lookup: { from: User.collection.name, localField: "processedBy", foreignField: "_id", as: "_processor", pipeline: [{ $match: scope.users }, { $project: { fullName: 1 } }] } },
    { $set: { _vehicle: { $arrayElemAt: ["$_vehicle", 0] }, _processor: { $arrayElemAt: ["$_processor", 0] }, _requested: { $ifNull: ["$requestedDropDate", "$newToDate"] } } },
    // Explicit projection: no identities, documents, wallet, bill or user data.
    { $project: { bookingId: 1, status: 1, requestedDropDate: 1, requestedDropTime: 1, newToDate: 1, additionalDays: 1, additionalAmount: 1, reason: 1, rejectReason: 1, createdAt: 1, updatedAt: 1, processedAt: 1, approval: 1, _booking: 1, _handover: 1, _vehicle: 1, _processor: 1, _requested: 1 } },
  ];
}

function relationships(scope, admin) {
  return [...bookingRelationship(scope, admin), ...rentalRelationships(scope)];
}

function dto(row) {
  const b = row._booking || {}, h = row._handover || {}, v = row._vehicle || {};
  const status = ["accepted", "approved"].includes(row.status) ? "approved" : ["declined", "rejected"].includes(row.status) ? "rejected" : row.status;
  return {
    id: String(row._id), _id: String(row._id), status, storedStatus: row.status,
    booking: { id: id(b._id), reference: text(b.bookingCode), status: text(b.status), isDeleted: b.isDeleted === true },
    handover: { id: id(h._id), status: text(h.handoverStatus) },
    customer: { name: text(h.customer?.fullName) || text(b.customerName), mobileNumber: text(h.customer?.mobileNumber) || text(b.mobileNumber) },
    vehicle: { id: id(v._id), name: text(h.vehicle?.vehicleName) || text(v.vehicleName) || text(b.vehicleName), number: text(h.vehicle?.vehicleNumber) || text(v.vehicleNumber) || text(b.vehicleNumber), color: text(h.vehicle?.vehicleColor) || text(v.color) || text(b.vehicleColor), category: text(v.category) || text(v.vehicleType), currentDailyRate: number(v.pricePerDay), thumbnail: text(v.images?.[0]?.url) || text(v.images?.[0]) },
    pickup: date(h.trip?.pickupDateTime) || date(b.fromDate),
    currentReturn: date(h.trip?.dropDateTime) || date(b.toDate),
    currentReturnTime: h.trip?.dropDateTime ? null : text(b.dropTime),
    requestedReturn: date(row.requestedDropDate) || date(row.newToDate), requestedReturnTime: text(row.requestedDropTime),
    additionalDays: number(row.additionalDays), additionalAmount: number(row.additionalAmount),
    reason: text(row.reason), rejectReason: text(row.rejectReason),
    createdAt: date(row.createdAt), updatedAt: date(row.updatedAt), processedAt: date(row.processedAt),
    processedBy: row._processor ? { id: id(row._processor._id), name: text(row._processor.fullName) } : null,
    approval: row.approval ? { previousReturnAt: date(row.approval.previousReturnAt), newReturnAt: date(row.approval.newReturnAt), additionalAmount: number(row.approval.additionalAmount), previousDays: number(row.approval.previousDays), newDays: number(row.approval.newDays), previousTotalBill: number(row.approval.previousTotalBill), newTotalBill: number(row.approval.newTotalBill) } : null,
    canDecide: row.status === "pending" && Boolean(b._id),
    warnings: [!b._id && "The linked booking is unavailable; decisions are disabled.", !row._requested && "The requested return date was not recorded.", number(row.additionalAmount) === null && "The extension charge was not recorded; approval requires a confirmed charge."].filter(Boolean),
  };
}

export function buildExtensionListPipeline(f, scope, admin, { eagerRelationships = false } = {}) {
  const match = {};
  if (statuses[f.status]) match.status = { $in: statuses[f.status] };
  if (f.category !== "all") match.$or = [{ "_vehicle.category": f.category }, { "_vehicle.category": { $exists: false }, "_vehicle.vehicleType": f.category }];
  if (f.start || f.end) match.createdAt = { ...(f.start ? { $gte: f.start } : {}), ...(f.end ? { $lt: new Date(+f.end + 86400000) } : {}) };
  const search = [];
  if (f.search) {
    const re = new RegExp(literal(f.search), "i"), plate = f.search.replace(/[\s-]/g, "");
    search.push({ $match: { $or: ["_booking.bookingCode", "_booking.customerName", "_booking.mobileNumber", "_booking.vehicleName", "_handover.customer.fullName", "_handover.customer.mobileNumber", "_handover.vehicle.vehicleName", "_vehicle.vehicleName", "reason", "_processor.fullName"].map(key => ({ [key]: re })).concat(plate ? ["_booking.vehicleNumber", "_handover.vehicle.vehicleNumber", "_vehicle.vehicleNumber"].map(key => ({ [key]: new RegExp(plate.split("").map(literal).join("[\\s-]*"), "i") })) : []) } });
  }
  // Booking establishes ownership before counts or pagination. Optional display
  // relationships need only the visible page unless search/category uses them.
  const joined = eagerRelationships || Boolean(f.search) || f.category !== "all";
  return [...bookingRelationship(scope, admin),
    ...(joined ? rentalRelationships(scope) : [{ $set: { _requested: { $ifNull: ["$requestedDropDate", "$newToDate"] } } }]), { $facet: {
    stats: [{ $group: { _id: null, total: { $sum: 1 }, pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } }, approved: { $sum: { $cond: [{ $in: ["$status", ["approved", "accepted"]] }, 1, 0] } }, rejected: { $sum: { $cond: [{ $in: ["$status", ["rejected", "declined"]] }, 1, 0] } } } }],
    rows: [{ $match: match }, ...search, { $sort: sorts[f.sort] }, { $skip: (f.page - 1) * f.limit }, { $limit: f.limit }, ...(joined ? [] : rentalRelationships(scope))],
    count: [{ $match: match }, ...search, { $count: "total" }],
  } }];
}

export async function extensionRequests(user, query = {}) {
  const f = filters(query), scope = await fleetReadScope(user, "Extension requests");
  const [result] = await ExtendBooking.aggregate(buildExtensionListPipeline(f, scope, user.role === "SUPER_ADMIN"));
  const total = result.count[0]?.total || 0, { _id, ...stats } = result.stats[0] || { total: 0, pending: 0, approved: 0, rejected: 0 };
  return { success: true, data: result.rows.map(dto), stats, pagination: { page: f.page, limit: f.limit, total, pages: Math.max(1, Math.ceil(total / f.limit)), hasMore: f.page * f.limit < total }, meta: { scope: "global_authorized", timezone: "Asia/Kolkata", approvalEffect: "booking_and_rental_extension" } };
}

export async function extensionRequest(user, requestId) {
  if (!id(requestId)) throw new ApiError(400, "Invalid extension request ID.");
  const scope = await fleetReadScope(user, "Extension requests");
  const [row] = await ExtendBooking.aggregate([{ $match: { _id: oid(requestId) } }, ...relationships(scope, user.role === "SUPER_ADMIN")]);
  if (!row) throw new ApiError(404, "Extension request not found or unavailable for your account.");
  return dto(row);
}

export async function decideExtensionRequest(user, requestId, body) {
  const status = typeof body?.status === "string" ? body.status.toLowerCase() : "";
  const rejectReason = typeof body?.rejectReason === "string" ? body.rejectReason.trim() : "";
  if (!["approved", "rejected"].includes(status)) throw new ApiError(400, "Status must be approved or rejected.");
  if (status === "rejected" && (!rejectReason || rejectReason.length > 1000)) throw new ApiError(400, "A rejection reason of 1–1000 characters is required.");
  if (status === "approved") return approveExtension(user, requestId);
  const row = await extensionRequest(user, requestId);
  if (!row.canDecide) throw new ApiError(409, row.status !== "pending" ? "This request has already been processed." : "The linked booking is unavailable.");
  // Rejection does not change the rental. Approval uses the encompassing
  // booking/rental transaction above. Only the winning decision can notify.
  const updated = await ExtendBooking.findOneAndUpdate({ _id: oid(requestId), bookingId: oid(row.booking.id), status: "pending" }, { $set: { status, processedBy: user._id, processedAt: new Date(), rejectReason: status === "rejected" ? rejectReason : "" } }, { returnDocument: "after", runValidators: true }).lean();
  if (!updated) throw new ApiError(409, "This request has already been processed.");
  return updated;
}
