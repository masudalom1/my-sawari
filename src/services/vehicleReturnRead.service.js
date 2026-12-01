import mongoose from "mongoose";
import VehicleReturn from "../models/vehicleReturn.model.js";
import Handover from "../models/handover.model.js";
import Vehicle from "../models/vehicle.model.js";
import Booking from "../models/booking.model.js";
import User from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";

const DAY = 86400000;
const number = value => typeof value === "number" && Number.isFinite(value) ? value : null;
const text = value => typeof value === "string" && value.trim() ? value.trim() : null;
const date = value => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
const id = value => value && /^[a-f\d]{24}$/i.test(String(value)) ? String(value) : null;
const numericFields = (value, fields) => Object.fromEntries(fields.map(key => [key, number(value?.[key])]));
const BILL_FIELDS = ["totalFare", "fastTagPayable", "pickupCharge", "dropCharge", "securityDeposit", "extraCharges", "discountAmount", "membershipDiscount", "couponDiscount", "manualDiscount", "totalAmount", "bookingAmountPaid", "amountReceivedNow", "totalCollected", "balanceAmount"];
const SETTLEMENT_FIELDS = ["pendingAmount", "lateReturnFine", "extraKmFine", "fuelUsageAmount", "damageAmount", "totalBalanceAmount", "amountCollected", "finalBalance"];
const PHOTO_LABELS = { vehicleFront: "Front", vehicleRear: "Rear", vehicleLeft: "Left side", vehicleRight: "Right side", toolkit: "Toolkit", tyreFront: "Front tyre", tyreRear: "Rear tyre", tyreLeft: "Left tyre", tyreRight: "Right tyre", spareTyre: "Spare tyre", helmet: "Helmet", tyreFrontLeft: "Front left tyre", tyreFrontRight: "Front right tyre", tyreRearLeft: "Rear left tyre", tyreRearRight: "Rear right tyre" };
const SORTS = {
  newest: { _returnDate: -1, _id: -1 }, oldest: { _returnDate: 1, _id: 1 },
  balance: { _balanceKnown: -1, _balanceSort: -1, _returnDate: -1, _id: -1 },
  balanceAsc: { _balanceKnown: -1, _balanceSort: 1, _returnDate: -1, _id: -1 },
  delay: { _delaySort: -1, _returnDate: -1, _id: -1 },
  kilometers: { kilometersAtReturn: -1, _id: -1 },
};
const escapeRegex = value => value.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");

async function readScope(user) {
  if (!user?._id) throw new ApiError(401, "Authentication required.");
  // Follow the existing website read boundary: Super Admin has global access;
  // staff share records owned by Users in their exact businessName tenant.
  if (user.role === "SUPER_ADMIN") return { records: {}, users: {} };
  if (!text(user.businessName)) throw new ApiError(403, "Vehicle return access is not configured for this account.");
  // Include inactive and soft-deleted owners so their historical returns remain
  // available. A missing owner cannot establish tenant access for a staff user.
  const owners = await User.distinct("_id", { businessName: user.businessName });
  return { records: { company: { $in: owners } }, users: { businessName: user.businessName } };
}

function readQuery(query, detail = false) {
  const allowed = new Set(detail ? ["view"] : ["view", "page", "limit", "search", "tab", "datePreset", "settlement", "timeStatus", "vehicleCategory", "receivedBy", "damage", "maintenance", "fromDate", "toDate", "sort"]);
  for (const [key, value] of Object.entries(query)) {
    if (!allowed.has(key) || typeof value !== "string") throw new ApiError(400, "Invalid return query parameter.");
  }
  const choose = (key, options, fallback) => {
    const value = query[key] ?? fallback;
    if (!options.includes(value)) throw new ApiError(400, `Invalid ${key} filter.`);
    return value;
  };
  if (detail) return {};
  const page = query.page ?? "1", limit = query.limit ?? "20";
  if (!/^[1-9]\d{0,5}$/.test(page) || Number(page) > 100000 || !["20", "50", "100"].includes(limit)) throw new ApiError(400, "Invalid return pagination.");
  const search = (query.search || "").trim();
  if (search.length > 100) throw new ApiError(400, "Search must contain at most 100 characters.");
  const receivedBy = query.receivedBy || "";
  if (receivedBy && !id(receivedBy)) throw new ApiError(400, "Invalid receivedBy filter.");
  const parseDay = key => {
    if (!query[key]) return null;
    const value = query[key];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new ApiError(400, "Invalid return date.");
    return new Date(`${value}T00:00:00+05:30`);
  };
  const from = parseDay("fromDate"), to = parseDay("toDate");
  if (from && to && from > to) throw new ApiError(400, "From date must be before or equal to to date.");
  return { page: Number(page), limit: Number(limit), search, from, to, receivedBy,
    tab: choose("tab", ["all", "today", "yesterday", "due"], "all"),
    datePreset: choose("datePreset", ["all", "today", "yesterday"], "all"),
    settlement: choose("settlement", ["all", "settled", "partial", "pending", "unknown"], "all"),
    timeStatus: choose("timeStatus", ["all", "Before Time", "On Time", "Delayed", "unknown"], "all"),
    vehicleCategory: choose("vehicleCategory", ["all", "car", "bike"], "all"),
    maintenance: choose("maintenance", ["all", "yes", "no"], "all"),
    damage: choose("damage", ["all", "yes", "no"], "all"), sort: choose("sort", Object.keys(SORTS), "newest") };
}

const knownBalance = { $and: [{ $isNumber: "$settlementDetails.finalBalance" }, { $gte: ["$settlementDetails.finalBalance", 0] }, { $lt: ["$settlementDetails.finalBalance", Infinity] }] };
const settlementKey = { $cond: [
  knownBalance,
  { $cond: [{ $eq: ["$settlementDetails.finalBalance", 0] }, "settled", { $cond: [
    { $and: [{ $isNumber: "$settlementDetails.amountCollected" }, { $gt: ["$settlementDetails.amountCollected", 0] }] }, "partial", "pending",
  ] }] }, "unknown",
] };
const base = [{ $set: {
  _returnDate: { $cond: [{ $eq: [{ $type: "$receivingTime" }, "date"] }, "$receivingTime", "$createdAt"] },
  _settlementKey: settlementKey,
  // The supplied model explicitly treats old records without a category as cars.
  _vehicleCategory: { $ifNull: ["$vehicleCategory", "car"] },
  _balanceKnown: { $cond: [knownBalance, 1, 0] },
  _balanceSort: { $cond: [knownBalance, "$settlementDetails.finalBalance", null] },
  _delaySort: { $cond: [{ $and: [{ $eq: ["$timeStatus", "Delayed"] }, { $isNumber: "$delayInMinutes" }, { $gte: ["$delayInMinutes", 0] }, { $lt: ["$delayInMinutes", Infinity] }] }, "$delayInMinutes", -1] },
} }];

function relationships(scope, detail = false) {
  return [
    { $lookup: { from: Vehicle.collection.collectionName, localField: "vehicle", foreignField: "_id", as: "_vehicle",
      pipeline: [{ $match: scope.records }, { $project: { vehicleName: 1, vehicleNumber: 1, manufacturer: 1, model: 1, variant: 1, color: 1, ...(detail ? { "images.url": 1 } : {}) } }] } },
    { $lookup: { from: Handover.collection.collectionName, localField: "handover", foreignField: "_id", as: "_handover",
      pipeline: [{ $match: scope.records }, { $project: {
        company: 1, bookingId: 1, createdAt: 1, "customer.fullName": 1, "customer.mobileNumber": 1,
        "vehicle.vehicleName": 1, "vehicle.vehicleNumber": 1, "vehicle.vehicleColor": 1, "trip.pickupDateTime": 1, "trip.dropDateTime": 1,
        ...(detail ? { "payment.paymentStatus": 1, "payment.refundedAmount": 1, "payment.refundDue": 1,
          "payment.billSummary.returnCharges.total": 1,
          ...Object.fromEntries(BILL_FIELDS.map(key => [`payment.billSummary.${key}`, 1])),
        } : { "payment.billSummary.totalAmount": 1 }),
      } }] } },
    { $lookup: { from: User.collection.collectionName, localField: "receivedBy", foreignField: "_id", as: "_receiver",
      pipeline: [{ $match: scope.users }, { $project: { fullName: 1, role: 1 } }] } },
    ...(detail ? [{ $lookup: { from: User.collection.collectionName, localField: "createdBy", foreignField: "_id", as: "_creator",
      pipeline: [{ $match: scope.users }, { $project: { fullName: 1, role: 1 } }] } },
    { $set: { _creator: { $arrayElemAt: ["$_creator", 0] } } }] : []),
    { $set: { _vehicle: { $arrayElemAt: ["$_vehicle", 0] }, _handover: { $let: {
      vars: { record: { $arrayElemAt: ["$_handover", 0] } }, in: { $cond: [
        { $and: [{ $ne: [{ $ifNull: ["$$record.company", null] }, null] }, { $eq: ["$$record.company", "$company"] }] },
        "$$record", null,
      ] },
    } }, _receiver: { $arrayElemAt: ["$_receiver", 0] } } },
    // The embedded Handover.customer is a snapshot, not a Customer reference.
    { $lookup: { from: Booking.collection.collectionName, localField: "_handover.bookingId", foreignField: "_id", as: "_booking",
      pipeline: [{ $match: scope.records }, { $project: { bookingCode: 1, createdAt: 1, fromDate: 1, toDate: 1, status: 1 } }] } },
    { $set: { _booking: { $arrayElemAt: ["$_booking", 0] } } },
  ];
}

function rowDto(row, detail = false) {
  // Never attach a mismatched company handover merely because a corrupted ID
  // points at it, even when the requester can access both companies.
  const h = row._handover && String(row._handover.company) === String(row.company) ? row._handover : null;
  const v = row._vehicle, receiver = row._receiver, booking = h ? row._booking : null;
  const settlement = row.settlementDetails;
  const dto = {
    id: id(row._id), handoverId: id(row.handover),
    vehicle: { id: id(row.vehicle), name: text(v?.vehicleName) || text(h?.vehicle?.vehicleName), number: text(v?.vehicleNumber) || text(h?.vehicle?.vehicleNumber),
      manufacturer: text(v?.manufacturer), model: text(v?.model), variant: text(v?.variant), color: text(v?.color) || text(h?.vehicle?.vehicleColor), found: !!v },
    customer: { name: text(row.customerName) || text(h?.customer?.fullName), mobileNumber: text(row.mobileNumber) || text(h?.customer?.mobileNumber) },
    receivedBy: { id: id(row.receivedBy), name: text(receiver?.fullName), role: text(receiver?.role) },
    booking: { id: id(booking?._id), reference: text(booking?.bookingCode), createdAt: date(booking?.createdAt), status: text(booking?.status), found: !!booking },
    returnAt: date(row.receivingTime), recordedAt: date(row.createdAt), scheduledReturnAt: date(row.scheduledReturnTime) || date(h?.trip?.dropDateTime),
    returnStatus: text(row.returnStatus), timeStatus: text(row.timeStatus), delayText: text(row.delayText), delayInMinutes: number(row.delayInMinutes),
    fuelLevel: number(row.fuelLevel), kilometersAtReturn: number(row.kilometersAtReturn), hasDamage: typeof row.hasDamage === "boolean" ? row.hasDamage : null,
    settlement: { key: row._settlementKey, recordedStatus: text(settlement?.status), ...numericFields(settlement, SETTLEMENT_FIELDS), paymentMode: text(settlement?.paymentMode) },
    billAmount: number(h?.payment?.billSummary?.totalAmount),
  };
  if (!detail) return dto;
  const savedBill = h?.payment?.billSummary;
  return { ...dto, updatedAt: date(row.updatedAt), handoverFound: !!h,
    createdBy: { id: id(row.createdBy), name: text(row._creator?.fullName), role: text(row._creator?.role), found: !!row._creator },
    bill: savedBill ? { ...numericFields(savedBill, BILL_FIELDS), paymentStatus: text(h?.payment?.paymentStatus),
      refundedAmount: number(h?.payment?.refundedAmount), refundDue: number(h?.payment?.refundDue),
      returnChargesTotal: number(savedBill.returnCharges?.total) } : null,
    settlement: { ...dto.settlement, balanceReason: text(settlement?.balanceReason), settledAt: date(settlement?.settledAt),
      paymentBreakdown: numericFields(settlement?.paymentBreakdown, ["cash", "phonePe", "gpay", "razorpay"]) },
    maintenance: row.maintenanceDetails ? { required: typeof row.maintenanceDetails.required === "boolean" ? row.maintenanceDetails.required : null,
      reason: text(row.maintenanceDetails.reason), estimatedDays: number(row.maintenanceDetails.estimatedDays), estimatedCompletionDate: date(row.maintenanceDetails.estimatedCompletionDate) } : null,
    damage: { notes: text(row.damageNotes), inspection: (Array.isArray(row.inspection) ? row.inspection : []).map(item => ({ itemName: text(item.itemName), condition: text(item.condition), note: text(item.note) })),
      ...numericFields(row.damageCostDetails, ["repairEstimate", "repairDays", "actualRepairCost"]), status: text(row.damageCostDetails?.status),
      repairedAt: date(row.damageCostDetails?.repairedAt), remarks: text(row.damageCostDetails?.remarks) },
    photos: {
      condition: Object.entries(PHOTO_LABELS).flatMap(([key, label]) => text(row.images?.[key]) ? [{ label, url: row.images[key] }] : []),
      damage: (Array.isArray(row.damageImages) ? row.damageImages : []).filter(text).map((url, i) => ({ label: `Damage ${i + 1}`, url })),
      additional: (Array.isArray(row.additionalImages) ? row.additionalImages : []).filter(text).map((url, i) => ({ label: `Additional photo ${i + 1}`, url })),
      catalog: (Array.isArray(v?.images) ? v.images : []).flatMap((image, i) => text(image.url) ? [{ label: `Catalog photo ${i + 1}`, url: image.url }] : []),
    },
    timeline: [
      { label: "Booking created", at: date(booking?.createdAt) },
      { label: "Handover recorded", at: date(h?.createdAt) },
      { label: "Scheduled return", at: dto.scheduledReturnAt, planned: true },
      { label: "Vehicle received", at: dto.returnAt, name: dto.receivedBy.name },
      { label: "Settlement recorded", at: date(settlement?.settledAt) },
    ].filter(event => event.at),
  };
}

export async function getReturnTrackingDashboard(user, query, now = new Date()) {
  const filters = readQuery(query);
  const scope = await readScope(user);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  const start = new Date(`${today}T00:00:00+05:30`), yesterday = new Date(start.getTime() - DAY), tomorrow = new Date(start.getTime() + DAY);
  const match = {};
  if (filters.from || filters.to) match._returnDate = { ...(filters.from ? { $gte: filters.from } : {}), ...(filters.to ? { $lt: new Date(filters.to.getTime() + DAY) } : {}) };
  if (filters.settlement !== "all") match._settlementKey = filters.settlement;
  if (filters.timeStatus !== "all") match.timeStatus = filters.timeStatus === "unknown" ? { $nin: ["Before Time", "On Time", "Delayed"] } : filters.timeStatus;
  if (filters.damage !== "all") match.hasDamage = filters.damage === "yes";
  if (filters.vehicleCategory !== "all") match._vehicleCategory = filters.vehicleCategory;
  if (filters.receivedBy) match.receivedBy = new mongoose.Types.ObjectId(filters.receivedBy);
  // Missing maintenance snapshots are unknown: the historical schema dropped
  // this field, so absence cannot establish that maintenance was not required.
  if (filters.maintenance !== "all") match["maintenanceDetails.required"] = filters.maintenance === "yes";
  const preset = filters.datePreset === "today" ? { _returnDate: { $gte: start, $lt: tomorrow } }
    : filters.datePreset === "yesterday" ? { _returnDate: { $gte: yesterday, $lt: start } } : {};
  const tab = filters.tab === "today" ? { _returnDate: { $gte: start, $lt: tomorrow } }
    : filters.tab === "yesterday" ? { _returnDate: { $gte: yesterday, $lt: start } }
    : filters.tab === "due" ? { _settlementKey: { $in: ["partial", "pending"] } } : {};
  const searchMatch = {};
  if (filters.search) {
    searchMatch.$or = ["customerName", "mobileNumber", "_handover.customer.fullName", "_handover.customer.mobileNumber", "_vehicle.vehicleName", "_vehicle.vehicleNumber", "_vehicle.manufacturer", "_vehicle.model", "_handover.vehicle.vehicleName", "_handover.vehicle.vehicleNumber", "_booking.bookingCode", "_receiver.fullName"]
      .map(key => ({ [key]: { $regex: escapeRegex(filters.search), $options: "i" } }));
    const plate = filters.search.replace(/[\s-]/g, "");
    if (/^[a-z\d]+$/i.test(plate)) {
      const pattern = [...plate].map(escapeRegex).join("[\\s-]*");
      searchMatch.$or.push(...["_vehicle.vehicleNumber", "_handover.vehicle.vehicleNumber"].map(key => ({ [key]: { $regex: pattern, $options: "i" } })));
    }
  }
  const filtered = [{ $match: { $and: [match, preset, tab, searchMatch] } }];
  const [result] = await VehicleReturn.aggregate([{ $match: scope.records }, { $project: {
    company: 1, handover: 1, vehicle: 1, customerName: 1, mobileNumber: 1, receivedBy: 1,
    receivingTime: 1, createdAt: 1, scheduledReturnTime: 1, timeStatus: 1, delayText: 1,
    delayInMinutes: 1, fuelLevel: 1, kilometersAtReturn: 1, hasDamage: 1, returnStatus: 1, vehicleCategory: 1, "maintenanceDetails.required": 1,
    ...Object.fromEntries([...SETTLEMENT_FIELDS, "status", "paymentMode"].map(key => [`settlementDetails.${key}`, 1])),
  } }, ...base, ...(filters.search ? relationships(scope) : []), { $facet: {
    stats: [{ $group: { _id: null, total: { $sum: 1 },
      today: { $sum: { $cond: [{ $and: [{ $gte: ["$_returnDate", start] }, { $lt: ["$_returnDate", tomorrow] }] }, 1, 0] } },
      yesterday: { $sum: { $cond: [{ $and: [{ $gte: ["$_returnDate", yesterday] }, { $lt: ["$_returnDate", start] }] }, 1, 0] } },
      due: { $sum: { $cond: [{ $in: ["$_settlementKey", ["partial", "pending"]] }, 1, 0] } },
      unavailableBalances: { $sum: { $cond: [{ $eq: ["$_settlementKey", "unknown"] }, 1, 0] } },
    } }],
    count: [...filtered, { $count: "total" }],
    rows: [...filtered, { $sort: SORTS[filters.sort] }, { $skip: (filters.page - 1) * filters.limit }, { $limit: filters.limit },
      ...(filters.search ? [] : relationships(scope))],
    receivers: [
      { $group: { _id: "$receivedBy" } }, { $match: { _id: { $type: "objectId" } } },
      { $lookup: { from: User.collection.collectionName, localField: "_id", foreignField: "_id", as: "employee",
        pipeline: [{ $match: scope.users }, { $project: { fullName: 1 } }] } },
      { $unwind: "$employee" }, { $match: { "employee.fullName": { $type: "string", $regex: "\\S" } } },
      { $project: { _id: 1, name: "$employee.fullName" } }, { $sort: { name: 1, _id: 1 } },
    ],
  } }]);
  const total = result?.count[0]?.total || 0;
  const { _id, ...stats } = result?.stats[0] || { total: 0, today: 0, yesterday: 0, due: 0, unavailableBalances: 0 };
  return { success: true, data: (result?.rows || []).map(row => rowDto(row)), stats,
    filterOptions: { receivedBy: (result?.receivers || []).map(employee => ({ id: String(employee._id), name: text(employee.name) })) },
    pagination: { page: filters.page, limit: filters.limit, total, pages: Math.max(1, Math.ceil(total / filters.limit)), hasMore: filters.page * filters.limit < total },
    meta: { scope: "global_authorized", resultsScope: "matching_filters", accessScope: user.role === "SUPER_ADMIN" ? "global" : "business", timeZone: "Asia/Kolkata", dateBasis: "receivingTime_or_createdAt", asOf: now.toISOString() } };
}

export async function getReturnTrackingDetails(user, handoverId, query) {
  readQuery(query, true);
  if (!/^[a-f\d]{24}$/i.test(handoverId)) throw new ApiError(400, "Invalid handover ID.");
  const scope = await readScope(user);
  const [row] = await VehicleReturn.aggregate([
    { $match: { ...scope.records, handover: new mongoose.Types.ObjectId(handoverId) } }, ...base, ...relationships(scope, true),
  ]);
  if (!row) throw new ApiError(404, "Vehicle return not found for this handover.");
  return { success: true, data: rowDto(row, true) };
}
