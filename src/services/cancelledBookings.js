import Booking from "../models/booking.model.js";
import Refund from "../models/refundRequest.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import User from "../models/user.model.js";
import Vehicle from "../models/vehicle.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { currentIndiaDate, parseIndiaDate, shiftIndiaDate } from "../utils/indiaDateRange.js";

export function cancelledBookingFilters(query = {}) {
  const choice = (key, values, fallback) => {
    const value = query[key] ?? fallback;
    if (typeof value !== "string" || !values.includes(value)) throw new ApiError(400, `Invalid ${key} filter.`);
    return value;
  };
  const integer = (key, fallback, max) => {
    const value = query[key] ?? String(fallback);
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw new ApiError(400, `Invalid ${key}.`);
    return Number(value);
  };
  const q = query.q ?? "";
  if (typeof q !== "string" || q.length > 120) throw new ApiError(400, "Search must contain at most 120 characters.");
  const period = choice("period", ["all", "today", "yesterday", "month", "lastMonth", "custom"], "all");
  const dateField = choice("dateField", ["cancelledAt", "createdAt"], "cancelledAt");
  const source = choice("source", ["all", "customer_app", "operation_app", "dashboard", "other", "unrecorded"], "all");
  const refund = choice("refund", ["all", "none", "pending", "approved", "refunded", "rejected"], "all");
  const sort = choice("sort", ["newest", "oldest"], "newest");
  const page = integer("page", 1, 100000), limit = integer("limit", 20, 100);
  if (![10, 20, 50, 100].includes(limit)) throw new ApiError(400, "Unsupported page size.");
  let from, to;
  const today = currentIndiaDate();
  if (period === "custom") { from = query.from; to = query.to; }
  else if (query.from !== undefined || query.to !== undefined) throw new ApiError(400, "Custom dates require the Custom Date Range filter.");
  if (period === "today") from = to = today;
  if (period === "yesterday") from = to = shiftIndiaDate(today, -1);
  if (period === "month") {
    from = `${today.slice(0, 7)}-01`;
    const nextMonth = new Date(`${from}T00:00:00Z`); nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    to = shiftIndiaDate(nextMonth.toISOString().slice(0, 10), -1);
  }
  if (period === "lastMonth") { to = shiftIndiaDate(`${today.slice(0, 7)}-01`, -1); from = `${to.slice(0, 7)}-01`; }
  let range;
  if (period !== "all") {
    const start = parseIndiaDate(from, "From date"), end = parseIndiaDate(to, "To date");
    if (start > end) throw new ApiError(400, "From date must be on or before To date.");
    range = { $gte: start, $lt: new Date(end.getTime() + 86400000) };
  }
  return { q: q.trim(), period, dateField, source, refund, sort, page, limit, range };
}

const nullableNumber = path => ({ $cond: [{ $isNumber: path }, path, null] });
const nullableText = value => typeof value === "string" && value.trim() ? value.trim() : null;
const iso = value => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;

export async function readCancelledBookings(user, query) {
  const filters = cancelledBookingFilters(query);
  const scope = await fleetReadScope(user, "Canceled bookings");
  const match = { ...scope.records, status: "cancelled", isDeleted: { $ne: true }, deletedAt: null };
  if (filters.range) match[filters.dateField] = filters.range;
  if (filters.source !== "all") match.bookingSource = filters.source === "unrecorded" ? { $in: [null, ""] } : filters.source;
  if (filters.q) {
    const expression = { $regex: filters.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    match.$or = ["bookingCode", "customerName", "mobileNumber", "vehicleName", "vehicleNumber", "cancellationReason"].map(key => ({ [key]: expression }));
    const vehicleIds = await Vehicle.distinct("_id", { $or: [{ vehicleName: expression }, { vehicleNumber: expression }] });
    if (vehicleIds.length) match.$or.push({ vehicleId: { $in: vehicleIds } });
  }
  const direction = filters.sort === "oldest" ? 1 : -1;
  const result = await Booking.aggregate([
    { $match: match },
    { $project: { company: 1, bookingCode: 1, customerName: 1, mobileNumber: 1, vehicleId: 1, vehicleName: 1, vehicleNumber: 1,
      fromDate: 1, toDate: 1, pickupTime: 1, dropTime: 1, bookingSource: 1, cancellationReason: 1, cancelledAt: 1, cancelledBy: 1, createdAt: 1,
      bookingAmount: 1, quotationAmount: 1, "payment.totalAmount": 1, "payment.billSummary.totalAmount": 1,
      "payment.bookingAmountPaid": 1, "payment.paymentMethod": 1, paymentMethod: 1 } },
    { $lookup: { from: Refund.collection.collectionName, localField: "_id", foreignField: "bookingId", let: { company: "$company" },
      pipeline: [{ $match: { $expr: { $eq: ["$company", "$$company"] } } },
        { $project: { amount: 1, status: 1, refundSource: 1 } }], as: "refunds" } },
    ...(filters.refund === "none" ? [{ $match: { refunds: { $size: 0 } } }] : filters.refund !== "all" ? [
      { $match: { "refunds.status": { $in: [filters.refund, filters.refund[0].toUpperCase() + filters.refund.slice(1)] } } },
    ] : []),
    { $facet: {
      summary: [{ $group: { _id: null, total: { $sum: 1 }, withRefund: { $sum: { $cond: [{ $gt: [{ $size: "$refunds" }, 0] }, 1, 0] } } } }],
      rows: [
        { $sort: { [filters.dateField]: direction, _id: direction } }, { $skip: (filters.page - 1) * filters.limit }, { $limit: filters.limit },
        // Related payment/actor/vehicle reads are restricted to the requested page.
        { $lookup: { from: PaymentHistory.collection.collectionName, localField: "_id", foreignField: "bookingId", let: { company: "$company" },
          pipeline: [{ $match: { type: "booking", $expr: { $or: [{ $eq: ["$company", "$$company"] }, { $eq: [{ $ifNull: ["$company", null] }, null] }] } } },
            { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" }, missingAmount: { $sum: { $cond: [{ $isNumber: "$amount" }, 0, 1] } }, methods: { $addToSet: "$paymentMethod" } } }], as: "_payments" } },
        { $lookup: { from: User.collection.collectionName, localField: "cancelledBy", foreignField: "_id", pipeline: [{ $project: { fullName: 1 } }], as: "_actor" } },
        { $lookup: { from: Vehicle.collection.collectionName, localField: "vehicleId", foreignField: "_id", pipeline: [{ $project: { vehicleName: 1, vehicleNumber: 1 } }], as: "_vehicle" } },
        { $set: { bookingTotal: nullableNumber({ $ifNull: ["$payment.billSummary.totalAmount", "$payment.totalAmount", "$quotationAmount"] }),
          bookingAdvance: nullableNumber({ $ifNull: ["$payment.bookingAmountPaid", "$bookingAmount"] }) } },
      ],
    } },
  ]).allowDiskUse(true);
  const summary = result[0]?.summary[0] || { total: 0, withRefund: 0 };
  const data = (result[0]?.rows || []).map(booking => {
    const receipts = booking._payments[0];
    return { id: String(booking._id), bookingCode: nullableText(booking.bookingCode), status: "cancelled",
      customerName: nullableText(booking.customerName), mobileNumber: nullableText(booking.mobileNumber),
      vehicleName: nullableText(booking.vehicleName) || nullableText(booking._vehicle[0]?.vehicleName),
      vehicleNumber: nullableText(booking.vehicleNumber) || nullableText(booking._vehicle[0]?.vehicleNumber),
      fromDate: iso(booking.fromDate), toDate: iso(booking.toDate), pickupTime: nullableText(booking.pickupTime), dropTime: nullableText(booking.dropTime),
      source: nullableText(booking.bookingSource), reason: nullableText(booking.cancellationReason), cancelledAt: iso(booking.cancelledAt), createdAt: iso(booking.createdAt),
      cancelledBy: booking.cancelledBy ? { id: String(booking.cancelledBy), name: nullableText(booking._actor[0]?.fullName) } : null,
      bookingTotal: booking.bookingTotal, paidAmount: receipts ? receipts.missingAmount ? null : Math.round((receipts.amount + Number.EPSILON) * 100) / 100 : booking.bookingAdvance,
      paidAmountSource: receipts ? "payment_history" : "booking",
      paymentMethods: receipts ? receipts.methods.filter(method => typeof method === "string" && method.trim()) : [booking.payment?.paymentMethod || booking.paymentMethod].filter(Boolean),
      refunds: booking.refunds.map(refund => ({ id: String(refund._id), status: nullableText(refund.status)?.toLowerCase() ?? null, amount: typeof refund.amount === "number" && Number.isFinite(refund.amount) ? refund.amount : null })),
    };
  });
  return { success: true, data, summary: { total: summary.total, withRefund: summary.withRefund, withoutRefund: summary.total - summary.withRefund },
    pagination: { page: filters.page, limit: filters.limit, total: summary.total, totalPages: Math.ceil(summary.total / filters.limit) } };
}
