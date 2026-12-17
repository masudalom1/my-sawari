import mongoose from "mongoose";
import Handover from "../models/handover.model.js";
import Booking from "../models/booking.model.js";
import Vehicle from "../models/vehicle.model.js";
import User from "../models/user.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import VehicleReturn from "../models/vehicleReturn.model.js";
import ApiError from "../utils/ApiError.js";
import { fleetReadScope } from "./fleetReadScope.js";
import { ACTIVE_RENTAL_MATCH } from "./activeRental.service.js";

const DAY = 86400000;
const text = v => typeof v === "string" && v.trim() ? v.trim() : null;
const num = v => typeof v === "number" && Number.isFinite(v) ? v : null;
const date = v => v instanceof Date && Number.isFinite(v.getTime()) ? v.toISOString() : null;
const id = v => v && /^[a-f\d]{24}$/i.test(String(v)) ? String(v) : null;
const regex = v => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const objectId = v => new mongoose.Types.ObjectId(v);
const BOOKING_STATUSES = ["draft", "confirmed", "active", "completed", "cancelled"];
const HANDOVER_STATUSES = ["active", "returned", "cancelled"];
// These expressions are shared by summary counts and their table tabs.
const SUMMARY_RULES = {
  active: { $and: [{ $eq: ["$handoverStatus", "active"] }, { $in: ["$bookingStatus", ["confirmed", "active"]] }] },
  pending: { $and: [{ $in: ["$bookingStatus", ["confirmed", "active", "completed"]] }, { $in: ["$handoverStatus", ["active", "returned"]] }, { $eq: ["$_balanceKnown", 1] }, { $gt: ["$_balance", 0] }] },
};
const DATES = { createdAt: "createdAt", pickup: "trip.pickupDateTime", drop: "trip.dropDateTime" };
const SORTS = { newest: { createdAt: -1, _id: -1 }, oldest: { createdAt: 1, _id: 1 }, pickup: { "trip.pickupDateTime": 1, _id: 1 }, drop: { "trip.dropDateTime": 1, _id: 1 }, balance: { _balanceKnown: -1, _balance: -1, _id: -1 }, balanceAsc: { _balanceKnown: -1, _balance: 1, _id: -1 } };
const BILL_FIELDS = ["totalFare", "driverCharge", "fastTagPayable", "pickupCharge", "dropCharge", "securityDeposit", "extraCharges", "discountAmount", "membershipDiscount", "couponDiscount", "manualDiscount", "sawariCashUsed", "totalAmount", "bookingAmountPaid", "amountReceivedNow", "totalCollected", "balanceAmount", "refundedAmount", "refundDue"];
const CHANNELS = ["cash", "phonePe", "gpay", "razorpay"];
const PHOTOS = {
  identity: { idCardFront: "ID front", idCardBack: "ID back", drivingLicenseFront: "Driving licence front", drivingLicenseBack: "Driving licence back" },
  customer: { customerPhoto: "Customer form photo", customerProfileImage: "Customer profile", customerWithVehicle: "Customer with vehicle" },
  vehicle: { vehicleFront: "Front", vehicleRear: "Rear", vehicleLeft: "Left side", vehicleRight: "Right side", tyreFront: "Front tyre", tyreRear: "Rear tyre", tyreLeft: "Left tyre", tyreRight: "Right tyre", bikeHandle: "Bike handle", indicator: "Indicator", toolkit: "Toolkit", spareTyre: "Spare tyre", odometer: "Odometer", fuelGauge: "Fuel gauge", interior: "Interior", roofTop: "Roof top", helmet: "Helmet" },
};
const photoGroup = (record, labels) => Object.entries(labels).flatMap(([key, label]) => text(record?.[key]) ? [{ label, url: record[key] }] : []);
const numeric = (record, keys) => Object.fromEntries(keys.map(key => [key, num(record?.[key])]));
const fields = (prefix, keys) => Object.fromEntries(keys.map(key => [`${prefix}.${key}`, 1]));

function readQuery(query, detail = false) {
  const allowed = new Set(detail ? ["view", "module", "paymentsPage", "paymentsLimit"] : ["view", "module", "search", "tab", "bookingStatus", "handoverStatus", "paymentStatus", "tripType", "vehicleCategory", "createdBy", "dateField", "fromDate", "toDate", "sort", "page", "limit"]);
  if (!detail && query.module === "activeRentals") for (const key of ["returnStatus", "overdue", "pickupFrom", "pickupTo", "returnFrom", "returnTo"]) allowed.add(key);
  if (query.module !== undefined && query.module !== "activeRentals") throw new ApiError(400, "Invalid handover module.");
  for (const [key, value] of Object.entries(query)) if (!allowed.has(key) || typeof value !== "string") throw new ApiError(400, "Invalid handover query parameter.");
  const choose = (key, values, fallback) => {
    const value = query[key] ?? fallback;
    if (!values.includes(value)) throw new ApiError(400, `Invalid ${key} filter.`);
    return value;
  };
  const pageKey = detail ? "paymentsPage" : "page", limitKey = detail ? "paymentsLimit" : "limit";
  const page = query[pageKey] ?? "1", limit = query[limitKey] ?? "20";
  if (!/^[1-9]\d{0,5}$/.test(page) || Number(page) > 100000 || !["20", "50", "100"].includes(limit)) throw new ApiError(400, "Invalid handover pagination.");
  if (detail) return { page: Number(page), limit: Number(limit) };
  const search = (query.search || "").trim();
  if (search.length > 100) throw new ApiError(400, "Search must contain at most 100 characters.");
  if (query.createdBy && !id(query.createdBy)) throw new ApiError(400, "Invalid createdBy filter.");
  const day = key => {
    const value = query[key];
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new ApiError(400, "Invalid handover date.");
    return new Date(`${value}T00:00:00+05:30`);
  };
  const from = day("fromDate"), to = day("toDate");
  if (from && to && from > to) throw new ApiError(400, "From date must be before or equal to to date.");
  const ranges = query.module === "activeRentals" ? Object.fromEntries(["pickupFrom", "pickupTo", "returnFrom", "returnTo"].map(key => [key, day(key)])) : {};
  for (const prefix of ["pickup", "return"]) if (ranges[`${prefix}From`] && ranges[`${prefix}To`] && ranges[`${prefix}From`] > ranges[`${prefix}To`]) throw new ApiError(400, `${prefix === "pickup" ? "Pickup" : "Return"} from date must be before or equal to to date.`);
  return { page: Number(page), limit: Number(limit), search, from, to, createdBy: query.createdBy,
    ...ranges, returnStatus: choose("returnStatus", ["all", "dueToday", "upcoming", "unknown"], "all"), overdue: choose("overdue", ["all", "yes", "no"], "all"),
    tab: choose("tab", ["all", "today", "yesterday", "draft", "active", "pending"], "all"),
    bookingStatus: choose("bookingStatus", ["all", ...BOOKING_STATUSES], "all"),
    handoverStatus: choose("handoverStatus", ["all", ...HANDOVER_STATUSES], "all"),
    paymentStatus: choose("paymentStatus", ["all", "paid", "partial", "pending"], "all"),
    tripType: choose("tripType", ["all", "local", "outstation"], "all"),
    vehicleCategory: choose("vehicleCategory", ["all", "car", "bike"], "all"),
    dateField: choose("dateField", Object.keys(DATES), "createdAt"), sort: choose("sort", Object.keys(SORTS), "newest"),
  };
}

const base = [
  { $set: { _balance: { $ifNull: ["$payment.billSummary.balanceAmount", "$payment.balanceAmount"] } } },
  { $set: { _balanceKnown: { $cond: [{ $and: [{ $isNumber: "$_balance" }, { $gte: ["$_balance", 0] }, { $lt: ["$_balance", Infinity] }] }, 1, 0] } } },
];

function activeRentalStages(scope) {
  return [
    { $match: ACTIVE_RENTAL_MATCH },
    { $lookup: { from: VehicleReturn.collection.collectionName, let: { handover: "$_id", company: "$company" }, as: "_closedRental", pipeline: [
      { $match: { ...scope.records, $expr: { $and: [{ $eq: ["$handover", "$$handover"] }, { $eq: ["$company", "$$company"] }] } } }, { $project: { _id: 1 } }, { $limit: 1 },
    ] } },
    { $lookup: { from: Booking.collection.collectionName, let: { booking: "$bookingId" }, as: "_inactiveRentalBooking", pipeline: [
      { $match: { ...scope.records, $expr: { $eq: ["$_id", "$$booking"] },
        $or: [{ status: { $nin: ["confirmed", "handover_pending", "vehicle_handover", "active"] } }, { isDeleted: true }, { vehicleReturn: { $ne: null } }] } },
      { $project: { _id: 1 } }, { $limit: 1 },
    ] } },
    { $match: { "_closedRental.0": { $exists: false }, "_inactiveRentalBooking.0": { $exists: false } } },
  ];
}

function relationships(scope, detail = false, rental = false) {
  return [
    { $lookup: { from: Vehicle.collection.collectionName, localField: "vehicle.vehicleId", foreignField: "_id", as: "_vehicle", pipeline: [{ $match: scope.records }, { $project: { vehicleName: 1, vehicleNumber: 1, category: 1, manufacturer: 1, model: 1, variant: 1, color: 1, ...(detail ? { fuelType: 1, seatingCapacity: 1, transmission: 1 } : {}), ...(rental ? { thumbnail: { $arrayElemAt: ["$images.url", 0] } } : {}) } }] } },
    { $lookup: { from: Booking.collection.collectionName, localField: "bookingId", foreignField: "_id", as: "_booking", pipeline: [{ $match: { ...scope.records, ...(rental ? { isDeleted: { $ne: true } } : {}) } }, { $project: { bookingCode: 1, status: 1, createdAt: 1 } }] } },
    { $lookup: { from: User.collection.collectionName, localField: "createdBy", foreignField: "_id", as: "_creator", pipeline: [{ $match: scope.users }, { $project: { fullName: 1, role: 1 } }] } },
    { $set: { _vehicle: { $arrayElemAt: ["$_vehicle", 0] }, _booking: { $arrayElemAt: ["$_booking", 0] }, _creator: { $arrayElemAt: ["$_creator", 0] } } },
    ...(detail ? [
      { $set: { _actorIds: { $concatArrays: [
        ["$company", "$assignedDriver", "$returnDetails.returnedBy", "$otpVerifiedBy"],
        { $ifNull: ["$extensionBills.createdBy", []] }, { $ifNull: ["$vehicleHistory.changedBy", []] },
        ...(rental ? [{ $ifNull: ["$rentalRequests.createdBy", []] }] : []),
      ] } } },
      { $lookup: { from: User.collection.collectionName, localField: "_actorIds", foreignField: "_id", as: "_actors", pipeline: [{ $match: scope.users }, { $project: { fullName: 1, role: 1, businessName: 1 } }] } },
      { $lookup: { from: VehicleReturn.collection.collectionName, localField: "_id", foreignField: "handover", as: "_returns", pipeline: [{ $match: scope.records }, { $project: { company: 1, receivingTime: 1, returnStatus: 1, timeStatus: 1, "settlementDetails.finalBalance": 1 } }] } },
    ] : []),
  ];
}

function billDto(row) {
  const payment = row.payment || {}, bill = payment.billSummary || {};
  // Newer stored handovers also retain these benefits at the top level.
  // Use them only when neither saved billing location recorded a value.
  const result = Object.fromEntries(BILL_FIELDS.map(key => [key, num(bill[key] ?? payment[key === "fastTagPayable" ? "fastTagPayableAmount" : key] ?? (["membershipDiscount", "sawariCashUsed"].includes(key) ? row[key] : undefined))]));
  const recordedRefund = bill.refundedAmount ?? payment.refundedAmount;
  // Existing getSingleHandover uses booking advance + cumulative receipts only
  // when totalCollected was not saved. The supplied newer model subtracts
  // recorded refunds from that cumulative amount. Never re-add extension bills.
  if (result.totalCollected === null && bill.totalCollected == null && payment.totalCollected == null && num(payment.bookingAmountPaid) !== null && num(payment.amountReceivedNow) !== null && (recordedRefund == null || num(recordedRefund) !== null)) {
    result.totalCollected = payment.bookingAmountPaid + payment.amountReceivedNow - (num(recordedRefund) ?? 0);
  }
  return { ...result, source: Object.keys(bill).length ? "saved_bill" : "legacy_payment", paymentStatus: text(payment.paymentStatus), paymentMethod: text(payment.paymentMethod) };
}

function rowDto(row) {
  const vehicle = row.vehicle || {}, v = row._vehicle;
  return { id: id(row._id), createdAt: date(row.createdAt), updatedAt: date(row.updatedAt),
    customer: { name: text(row.customer?.fullName), mobileNumber: text(row.customer?.mobileNumber), destination: text(row.customer?.destination) },
    vehicle: { id: id(vehicle.vehicleId), name: text(vehicle.vehicleName) || text(v?.vehicleName), number: text(vehicle.vehicleNumber) || text(v?.vehicleNumber), color: text(vehicle.vehicleColor) || text(v?.color), category: text(v?.category), found: !!v },
    booking: { id: id(row._booking?._id), reference: text(row._booking?.bookingCode), status: text(row._booking?.status), found: !!row._booking },
    trip: { type: text(row.trip?.tripType), days: num(row.trip?.numberOfDays), pickupAt: date(row.trip?.pickupDateTime), dropAt: date(row.trip?.dropDateTime) },
    createdBy: { id: id(row.createdBy), name: text(row._creator?.fullName), role: text(row._creator?.role) },
    bookingStatus: text(row.bookingStatus), handoverStatus: text(row.handoverStatus), bill: billDto(row),
  };
}

const listProjection = { company: 1, bookingId: 1, createdBy: 1, createdAt: 1, updatedAt: 1, bookingStatus: 1, handoverStatus: 1,
  ...fields("customer", ["fullName", "mobileNumber", "destination"]), ...fields("vehicle", ["vehicleId", "vehicleName", "vehicleNumber", "vehicleColor"]),
  ...fields("trip", ["tripType", "numberOfDays", "pickupDateTime", "dropDateTime"]),
  ...fields("payment", ["paymentStatus", "totalAmount", "balanceAmount", "bookingAmountPaid", "amountReceivedNow", "refundedAmount"]),
  ...fields("payment.billSummary", ["totalAmount", "totalCollected", "balanceAmount"]),
};

// List and details must agree about the current rental's return status. Use
// server time and IST boundaries; a missing scheduled return is not "Active".
function rentalDto(row, now, start = new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now)}T00:00:00+05:30`)) {
  const dto = rowDto(row), drop = row.trip?.dropDateTime;
  const known = drop instanceof Date && Number.isFinite(drop.getTime());
  return { ...dto, vehicle: { ...dto.vehicle, thumbnail: text(row.images?.vehicleFront) || text(row._vehicle?.thumbnail) },
    rentalStatus: !known ? "unknown" : drop < now ? "overdue" : drop >= start && drop < new Date(start.getTime() + DAY) ? "dueToday" : "active" };
}

export async function getHandoverTrackingList(user, query, now = new Date()) {
  const f = readQuery(query), scope = await fleetReadScope(user, "Vehicle handover");
  const rental = query.module === "activeRentals";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  const start = new Date(`${today}T00:00:00+05:30`), tomorrow = new Date(start.getTime() + DAY), yesterday = new Date(start.getTime() - DAY);
  const knownReturn = { $eq: [{ $type: "$trip.dropDateTime" }, "date"] };
  const returnRules = {
    dueToday: { $and: [knownReturn, { $gte: ["$trip.dropDateTime", start] }, { $lt: ["$trip.dropDateTime", tomorrow] }] },
    overdue: { $and: [knownReturn, { $lt: ["$trip.dropDateTime", now] }] },
    notOverdue: { $and: [knownReturn, { $gte: ["$trip.dropDateTime", now] }] },
    upcoming: { $and: [knownReturn, { $gte: ["$trip.dropDateTime", tomorrow] }] },
    unknown: { $not: [knownReturn] },
  };
  const match = {};
  for (const key of ["bookingStatus", "handoverStatus"]) if (f[key] !== "all") match[key] = f[key];
  if (f.paymentStatus !== "all") match["payment.paymentStatus"] = f.paymentStatus;
  if (f.tripType !== "all") match["trip.tripType"] = f.tripType;
  if (f.createdBy) match.createdBy = objectId(f.createdBy);
  if (f.vehicleCategory !== "all") match["_vehicle.category"] = f.vehicleCategory;
  if (f.from || f.to) match[DATES[f.dateField]] = { ...(f.from ? { $gte: f.from } : {}), ...(f.to ? { $lt: new Date(f.to.getTime() + DAY) } : {}) };
  const rentalFilters = [];
  if (rental) {
    if (f.returnStatus !== "all") rentalFilters.push({ $expr: returnRules[f.returnStatus] });
    if (f.overdue !== "all") rentalFilters.push({ $expr: returnRules[f.overdue === "yes" ? "overdue" : "notOverdue"] });
    for (const [prefix, field] of [["pickup", "trip.pickupDateTime"], ["return", "trip.dropDateTime"]]) {
      const from = f[`${prefix}From`], to = f[`${prefix}To`];
      if (from || to) rentalFilters.push({ [field]: { ...(from ? { $gte: from } : {}), ...(to ? { $lt: new Date(to.getTime() + DAY) } : {}) } });
    }
  }
  const tab = f.tab === "today" ? { createdAt: { $gte: start, $lt: tomorrow } } : f.tab === "yesterday" ? { createdAt: { $gte: yesterday, $lt: start } } : f.tab === "draft" ? { bookingStatus: "draft" } : SUMMARY_RULES[f.tab] ? { $expr: SUMMARY_RULES[f.tab] } : {};
  const search = {};
  if (f.search) {
    search.$or = ["customer.fullName", "customer.mobileNumber", "customer.destination", "vehicle.vehicleName", "vehicle.vehicleNumber", "_vehicle.vehicleName", "_vehicle.vehicleNumber", "_vehicle.manufacturer", "_vehicle.model", "_creator.fullName", "_booking.bookingCode"].map(key => ({ [key]: { $regex: regex(f.search), $options: "i" } }));
    if (/^[a-f\d]{6,24}$/i.test(f.search)) search.$or.push({ $expr: { $regexMatch: { input: { $toString: "$_id" }, regex: regex(f.search), options: "i" } } });
    const plate = f.search.replace(/[\s-]/g, "");
    if (/^[a-z\d]+$/i.test(plate)) search.$or.push(...["vehicle.vehicleNumber", "_vehicle.vehicleNumber"].map(key => ({ [key]: { $regex: [...plate].map(regex).join("[\\s-]*"), $options: "i" } })));
  }
  const joined = !!f.search || f.vehicleCategory !== "all";
  const filtered = [{ $match: { $and: [match, tab, search, ...rentalFilters] } }];
  const [result] = await Handover.aggregate([
    { $match: { ...scope.records, isDeleted: { $ne: true } } }, ...(rental ? activeRentalStages(scope) : []), { $project: { ...listProjection, ...(rental ? { "payment.refundDue": 1, "payment.billSummary.refundDue": 1 } : {}) } }, ...base, ...(joined ? relationships(scope, false, rental) : []),
    { $facet: {
      stats: [{ $group: { _id: null, total: { $sum: 1 }, drafts: { $sum: { $cond: [{ $eq: ["$bookingStatus", "draft"] }, 1, 0] } },
        today: { $sum: { $cond: [{ $and: [{ $gte: ["$createdAt", start] }, { $lt: ["$createdAt", tomorrow] }] }, 1, 0] } },
        yesterday: { $sum: { $cond: [{ $and: [{ $gte: ["$createdAt", yesterday] }, { $lt: ["$createdAt", start] }] }, 1, 0] } },
        active: { $sum: { $cond: [SUMMARY_RULES.active, 1, 0] } },
        pendingPayment: { $sum: { $cond: [SUMMARY_RULES.pending, 1, 0] } },
        ...(rental ? { returnsDueToday: { $sum: { $cond: [returnRules.dueToday, 1, 0] } }, overdueRentals: { $sum: { $cond: [returnRules.overdue, 1, 0] } } } : {}),
      } }],
      count: [...filtered, { $count: "total" }],
      rows: [...filtered, { $sort: SORTS[f.sort] }, { $skip: (f.page - 1) * f.limit }, { $limit: f.limit }, ...(joined ? [] : relationships(scope, false, rental))],
      creators: [{ $group: { _id: "$createdBy" } }, { $match: { _id: { $type: "objectId" } } },
        { $lookup: { from: User.collection.collectionName, localField: "_id", foreignField: "_id", as: "user", pipeline: [{ $match: scope.users }, { $project: { fullName: 1 } }] } },
        { $unwind: "$user" }, { $match: { "user.fullName": { $type: "string", $regex: "\\S" } } }, { $project: { name: "$user.fullName" } }, { $sort: { name: 1, _id: 1 } }],
    } },
  ]);
  const total = result?.count[0]?.total || 0, { _id, ...stats } = result?.stats[0] || { total: 0, today: 0, yesterday: 0, drafts: 0, active: 0, pendingPayment: 0 };
  return { success: true, data: (result?.rows || []).map(rental ? row => rentalDto(row, now, start) : rowDto), stats: rental ? { returnsDueToday: 0, overdueRentals: 0, ...stats } : stats,
    filterOptions: { createdBy: (result?.creators || []).map(v => ({ id: String(v._id), name: text(v.name) })) },
    pagination: { page: f.page, limit: f.limit, total, pages: Math.max(1, Math.ceil(total / f.limit)), hasMore: f.page * f.limit < total },
    meta: { scope: "global_authorized", resultsScope: "matching_filters", timeZone: "Asia/Kolkata", dateBasis: "createdAt", ...(rental ? { returnDateBasis: "trip.dropDateTime", dueTodayIncludesOverdueToday: true } : {}), accessScope: user.role === "SUPER_ADMIN" ? "global" : "business", asOf: now.toISOString() },
  };
}

function paymentsLookup(scope, page, limit) {
  return { $lookup: { from: PaymentHistory.collection.collectionName, let: { handover: "$_id", booking: { $ifNull: ["$_booking._id", null] }, recordedBooking: { $ifNull: ["$bookingId", null] } }, as: "_payments", pipeline: [
    { $match: { ...scope.records, $expr: { $or: [
      { $and: [{ $eq: ["$handoverId", "$$handover"] }, { $or: [{ $eq: [{ $ifNull: ["$bookingId", null] }, null] }, { $eq: ["$bookingId", "$$recordedBooking"] }] }] },
      { $and: [{ $ne: ["$$booking", null] }, { $eq: ["$bookingId", "$$booking"] }, { $eq: ["$type", "booking"] }, { $eq: [{ $ifNull: ["$handoverId", null] }, null] }] },
    ] } } },
    // One receipt document is one row. Internal collectionHistory tracks staff
    // remittance, not another payment by the customer, and is never unwound.
    { $facet: { count: [{ $count: "total" }], rows: [
      { $sort: { createdAt: 1, _id: 1 } }, { $skip: (page - 1) * limit }, { $limit: limit },
      { $lookup: { from: User.collection.collectionName, localField: "createdBy", foreignField: "_id", as: "actor", pipeline: [{ $match: scope.users }, { $project: { fullName: 1, role: 1 } }] } },
      { $project: { amount: 1, type: 1, note: 1, paymentMethod: 1, paymentBreakdown: 1, paymentDate: 1, customPaymentDate: 1, paymentTime: 1, createdAt: 1, transactionId: 1, createdBy: 1, actor: { $arrayElemAt: ["$actor", 0] } } },
    ] } },
  ] } };
}

export async function getHandoverTrackingDetails(user, handoverId, query, now = new Date()) {
  const f = readQuery(query, true);
  if (!id(handoverId)) throw new ApiError(400, "Invalid handover ID.");
  const scope = await fleetReadScope(user, "Vehicle handover");
  const rental = query.module === "activeRentals";
  const [row] = await Handover.aggregate([
    { $match: { ...scope.records, _id: objectId(handoverId), isDeleted: { $ne: true } } }, ...(rental ? activeRentalStages(scope) : []),
    { $project: { ...listProjection, ...fields("customer", ["alternateMobileNumber", "occupation", "origin"]), ...fields("identity", ["aadhaarNumber", "drivingLicenseNumber"]),
      ...fields("vehicle", ["handoverKm", "spareAvailable", "toolkitAvailable"]),
      ...fields("payment", [...BILL_FIELDS, "fastTagPayableAmount", "fuelLevel", "fastTagBalance", "driverMode", "paymentMethod", "paymentBreakdown", "refundBreakdown", "paymentDate", "customPaymentDate", "paymentTime"]),
      ...fields("payment.billSummary", BILL_FIELDS), ...fields("payment.billSummary.returnCharges", ["lateFine", "extraKmFine", "fuelCharge", "damageCharge", "total"]),
      ...fields("images", [...Object.values(PHOTOS).flatMap(v => Object.keys(v)), "damageImages"]),
      paymentDate: 1, customPaymentDate: 1, paymentTime: 1, notes: 1, assignedDriver: 1, otpStatus: 1, otpVerifiedAt: 1, otpVerifiedBy: 1,
      membershipDiscount: 1, sawariCashUsed: 1, hasUploadedImages: 1,
      ...(rental ? fields("rentalRequests", ["at", "reason", "createdBy"]) : {}),
      ...fields("returnDetails", ["returnedAt", "returnedBy", "remarks", "vehicleCondition"]),
      ...fields("extensionBills", ["_id", "billNumber", "billType", "previousDropDateTime", "newDropDateTime", "previousNumberOfDays", "newNumberOfDays", "extraDays", "extensionAmount", "amountCollected", "amountRefunded", "totalFareAfterThisBill", "reason", "createdBy", "createdAt", "paymentMethod", "paymentBreakdown"]),
      ...fields("vehicleHistory", ["_id", "oldVehicle", "newVehicle", "exchangeImages", "changedBy", "changedAt", "reason"]),
    } }, ...relationships(scope, true, rental), paymentsLookup(scope, f.page, f.limit),
  ]);
  if (!row) throw new ApiError(404, "Handover not found.");
  const actors = new Map((row._actors || []).map(actor => [String(actor._id), actor]));
  const actor = value => ({ id: id(value), name: text(actors.get(String(value))?.fullName), role: text(actors.get(String(value))?.role) });
  const company = actors.get(String(row.company));
  const dto = rental ? rentalDto(row, now) : rowDto(row), payment = row.payment || {};
  const receipts = row._payments?.[0], total = receipts?.count[0]?.total || 0;
  const masked = (value, length) => { const v = text(value)?.replace(/[\s-]/g, ""); return v && new RegExp(`^[a-z\\d]{${length}}$`, "i").test(v) ? `•••• ${v.slice(-4)}` : v ? "Redacted" : null; };
  const extensions = (Array.isArray(row.extensionBills) ? row.extensionBills : []).map(v => ({ id: id(v._id), ...numeric(v, ["billNumber", "previousNumberOfDays", "newNumberOfDays", "extraDays", "extensionAmount", "amountCollected", "amountRefunded", "totalFareAfterThisBill"]),
    type: ["extension", "reduction"].includes(v.billType) ? v.billType : null, previousDropAt: date(v.previousDropDateTime), newDropAt: date(v.newDropDateTime), reason: text(v.reason), createdAt: date(v.createdAt), createdBy: actor(v.createdBy), paymentMethod: text(v.paymentMethod), paymentBreakdown: numeric(v.paymentBreakdown, CHANNELS),
  })).sort((a, b) => (a.billNumber ?? Infinity) - (b.billNumber ?? Infinity) || String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  const exchanges = (Array.isArray(row.vehicleHistory) ? row.vehicleHistory : []).map(v => ({ id: id(v._id),
    oldVehicle: { id: id(v.oldVehicle?.vehicleId), name: text(v.oldVehicle?.vehicleName), number: text(v.oldVehicle?.vehicleNumber) },
    newVehicle: { id: id(v.newVehicle?.vehicleId), name: text(v.newVehicle?.vehicleName), number: text(v.newVehicle?.vehicleNumber) },
    at: date(v.changedAt), reason: text(v.reason), changedBy: actor(v.changedBy), photos: photoGroup(v.exchangeImages, { vehicleFront: "Front", vehicleRear: "Rear", vehicleLeft: "Left side", vehicleRight: "Right side", additional: "Additional" }),
  })).sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  const returned = (row._returns || []).find(v => String(v.company) === String(row.company));
  return { success: true, ...(rental ? { meta: { asOf: now.toISOString(), timeZone: "Asia/Kolkata", returnDateBasis: "trip.dropDateTime" } } : {}), data: { ...dto, notes: text(row.notes),
    company: { id: id(row.company), name: text(company?.fullName), businessName: text(company?.businessName), found: !!company },
    membershipDiscount: num(row.membershipDiscount), sawariCashUsed: num(row.sawariCashUsed), hasUploadedImages: typeof row.hasUploadedImages === "boolean" ? row.hasUploadedImages : null,
    customer: { ...dto.customer, alternateMobileNumber: text(row.customer?.alternateMobileNumber), occupation: text(row.customer?.occupation), origin: text(row.customer?.origin) },
    identity: { aadhaar: masked(row.identity?.aadhaarNumber, "12"), drivingLicence: masked(row.identity?.drivingLicenseNumber, "8,20") },
    vehicle: { ...dto.vehicle, manufacturer: text(row._vehicle?.manufacturer), model: text(row._vehicle?.model), variant: text(row._vehicle?.variant), fuelType: text(row._vehicle?.fuelType), seatingCapacity: num(row._vehicle?.seatingCapacity), transmission: text(row._vehicle?.transmission), handoverKm: num(row.vehicle?.handoverKm), spareAvailable: typeof row.vehicle?.spareAvailable === "boolean" ? row.vehicle.spareAvailable : null, toolkitAvailable: typeof row.vehicle?.toolkitAvailable === "boolean" ? row.vehicle.toolkitAvailable : null },
    payment: { fuelLevel: num(payment.fuelLevel), fastTagBalance: num(payment.fastTagBalance), driverMode: text(payment.driverMode), method: text(payment.paymentMethod), breakdown: numeric(payment.paymentBreakdown, CHANNELS), refundBreakdown: numeric(payment.refundBreakdown, CHANNELS), paidAt: date(payment.paymentDate) || date(payment.customPaymentDate) || date(row.paymentDate) || date(row.customPaymentDate), paymentTime: text(payment.paymentTime) || text(row.paymentTime) },
    returnCharges: numeric(payment.billSummary?.returnCharges, ["lateFine", "extraKmFine", "fuelCharge", "damageCharge", "total"]),
    assignedDriver: actor(row.assignedDriver), verification: { status: text(row.otpStatus), at: date(row.otpVerifiedAt), by: actor(row.otpVerifiedBy) },
    extensions, exchanges,
    ...(rental ? { rentalChanges: (Array.isArray(row.rentalRequests) ? row.rentalRequests : []).filter(v => text(v.reason)).map(v => ({ at: date(v.at), reason: text(v.reason), createdBy: actor(v.createdBy) })).reverse() } : {}),
    photos: { ...Object.fromEntries(Object.entries(PHOTOS).map(([key, labels]) => [key, photoGroup(row.images, labels)])), damage: (Array.isArray(row.images?.damageImages) ? row.images.damageImages : []).filter(text).map((url, i) => ({ label: `Pre-existing damage ${i + 1}`, url })) },
    payments: (receipts?.rows || []).map(v => ({ id: id(v._id), amount: num(v.amount), type: text(v.type), note: text(v.note), method: text(v.paymentMethod), breakdown: numeric(v.paymentBreakdown, CHANNELS), paidAt: date(v.paymentDate) || date(v.customPaymentDate), paymentTime: text(v.paymentTime), recordedAt: date(v.createdAt), reference: text(v.transactionId), createdBy: { id: id(v.createdBy), name: text(v.actor?.fullName), role: text(v.actor?.role) } })),
    paymentsPagination: { page: f.page, limit: f.limit, total, pages: Math.max(1, Math.ceil(total / f.limit)), hasMore: f.page * f.limit < total },
    vehicleReturn: returned ? { id: id(returned._id), at: date(returned.receivingTime), status: text(returned.returnStatus), timing: text(returned.timeStatus), finalBalance: num(returned.settlementDetails?.finalBalance) } : null,
    returnDetails: { at: date(row.returnDetails?.returnedAt), by: actor(row.returnDetails?.returnedBy), remarks: text(row.returnDetails?.remarks), condition: text(row.returnDetails?.vehicleCondition) },
    timeline: [
      { label: "Handover record created", at: dto.createdAt, name: dto.createdBy.name },
      { label: "Scheduled pickup", at: dto.trip.pickupAt, planned: true },
      ...extensions.map(v => ({ label: v.type === "reduction" ? "Rental reduced" : v.type === "extension" ? "Rental extended" : "Rental adjusted", at: v.createdAt, name: v.createdBy.name })),
      ...exchanges.map(v => ({ label: "Vehicle exchanged", at: v.at, name: v.changedBy.name })),
      { label: "Scheduled return", at: dto.trip.dropAt, planned: true },
      { label: "Vehicle returned", at: date(returned?.receivingTime) || date(row.returnDetails?.returnedAt) },
    ].filter(v => v.at).sort((a, b) => a.at.localeCompare(b.at)),
  } };
}
