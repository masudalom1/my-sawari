// Fleet Control Memberships page: reads, sells/renews and revokes documents in
// the shared "memberships" collection. Every figure comes from MongoDB; plan
// terms come from shared/membershipPlans.mjs (the same catalogue the customer
// app charges and discounts with).
import crypto from "node:crypto";
import mongoose from "mongoose";
import ApiError from "../utils/ApiError.js";
import Booking from "../models/booking.model.js";
import Customer from "../models/customer.model.js";
import Membership from "../models/membership.model.js";
import User from "../models/user.model.js";
import { currentIndiaDate, parseIndiaDate } from "../utils/indiaDateRange.js";
import {
  MEMBERSHIP_AMBIGUITY_MESSAGE,
  findCustomerByMobile,
  normalizeMobileNumber,
} from "./membershipLookup.js";
import {
  MEMBERSHIP_EXPIRING_SOON_DAYS,
  MEMBERSHIP_PLAN_CATALOG,
  MEMBERSHIP_PLAN_KEYS,
  MEMBERSHIP_STATUSES,
  MEMBERSHIP_VALIDITY_YEARS,
  PAYMENT_BREAKDOWN_FIELD,
  STAFF_MEMBERSHIP_PAYMENT_METHODS,
  membershipPlan,
} from "../../shared/membershipPlans.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const OBJECT_ID = /^[a-f\d]{24}$/i;
export const MEMBERSHIP_EXPORT_LIMIT = 5000;
export const MEMBERSHIP_PAGE_LIMIT = 100;

const STATUS_FILTERS = Object.freeze(["all", ...MEMBERSHIP_STATUSES, "expiring"]);
const SOURCE_FILTERS = Object.freeze(["all", "customer_app", "operation_app"]);
const DATE_FIELDS = Object.freeze({
  activatedAt: "activatedAt",
  expiresAt: "expiresAt",
  paidAt: "_paidAt",
  createdAt: "createdAt",
});
const SORT_FIELDS = Object.freeze({
  createdAt: "createdAt",
  activatedAt: "activatedAt",
  expiresAt: "expiresAt",
  paidAt: "_paidAt",
  amount: "payment.amount",
  totalSaved: "totalSaved",
  customerName: "customerName",
});

const isDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());
const iso = (value) => (isDate(value) ? value.toISOString() : null);
const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const money = (value) => (typeof value === "number" && Number.isFinite(value) ? roundMoney(value) : null);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------- Status ----------
// One rule set for the table, filters, KPIs and write guards. "active" matches
// services/membershipLookup.js exactly, which decides booking discounts.
export function membershipLifecycleStatus(membership, now = new Date()) {
  const { activatedAt, expiresAt, revokedAt } = membership || {};
  if (isDate(revokedAt) && isDate(expiresAt) && expiresAt <= revokedAt && expiresAt <= now) return "revoked";
  if (isDate(expiresAt) && expiresAt <= now) return "expired";
  if (membership?.payment?.status !== "completed" || !isDate(activatedAt) || !isDate(expiresAt)) return "inactive";
  if (activatedAt > now) return "scheduled";
  return "active";
}

const isDateExpression = (path) => ({ $eq: [{ $type: path }, "date"] });

// Aggregation twin of membershipLifecycleStatus (kept in step by tests).
export function membershipStatusExpression(now) {
  return {
    $switch: {
      branches: [
        {
          case: { $and: [
            isDateExpression("$revokedAt"),
            isDateExpression("$expiresAt"),
            { $lte: ["$expiresAt", "$revokedAt"] },
            { $lte: ["$expiresAt", now] },
          ] },
          then: "revoked",
        },
        {
          case: { $and: [isDateExpression("$expiresAt"), { $lte: ["$expiresAt", now] }] },
          then: "expired",
        },
        {
          case: { $or: [
            { $ne: ["$payment.status", "completed"] },
            { $not: [isDateExpression("$activatedAt")] },
            { $not: [isDateExpression("$expiresAt")] },
          ] },
          then: "inactive",
        },
        { case: { $gt: ["$activatedAt", now] }, then: "scheduled" },
      ],
      default: "active",
    },
  };
}

function inactiveReason(membership) {
  const paymentStatus = membership?.payment?.status;
  if (paymentStatus === "pending") return "payment_pending";
  if (paymentStatus === "failed") return "payment_failed";
  if (paymentStatus !== "completed") return "payment_unverified";
  return "incomplete_dates";
}

// A new term may replace the customer's single membership document only when
// it no longer gives benefits and no payment is still settling.
function renewalBlock(membership, now) {
  const status = membershipLifecycleStatus(membership, now);
  if (status === "active") {
    const label = membershipPlan(membership.plan)?.label;
    return `This customer already has an active ${label ? `${label} ` : ""}membership until ${formatIndiaDay(membership.expiresAt)}.`;
  }
  if (status === "scheduled") return "This customer has a membership that has not started yet.";
  if (status === "inactive" && membership.payment?.status === "pending") {
    return "This customer has a membership payment awaiting confirmation. Resolve it before selling a new membership.";
  }
  return null;
}

function renewableFilter(id, now) {
  const status = membershipStatusExpression(now);
  return {
    _id: id,
    $expr: {
      $or: [
        { $in: [status, ["expired", "revoked"]] },
        { $and: [{ $eq: [status, "inactive"] }, { $ne: ["$payment.status", "pending"] }] },
      ],
    },
  };
}

function formatIndiaDay(value) {
  if (!isDate(value)) return "an unknown date";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(value);
}

// ---------- Filters ----------

function textParam(query, name, maxLength) {
  const value = query[name];
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || value.length > maxLength) {
    throw new ApiError(400, `Invalid ${name} filter.`);
  }
  return value.trim();
}

function integerParam(query, name, fallback, min, max) {
  const value = query[name];
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) {
    throw new ApiError(400, `Invalid ${name}.`);
  }
  const number = Number(value);
  if (number < min || number > max) throw new ApiError(400, `Invalid ${name}.`);
  return number;
}

export function parseMembershipFilters(query = {}, { paginate = true } = {}) {
  const q = textParam(query, "q", 100);
  const status = textParam(query, "status", 20) || "all";
  const plan = textParam(query, "plan", 20) || "all";
  const source = textParam(query, "source", 20) || "all";
  const dateField = textParam(query, "dateField", 20) || "activatedAt";
  const from = textParam(query, "from", 10);
  const to = textParam(query, "to", 10);
  const [sortField, sortDirection = "desc", extra] = (textParam(query, "sort", 30) || "createdAt:desc").split(":");

  if (!STATUS_FILTERS.includes(status)) throw new ApiError(400, "Invalid status filter.");
  if (plan !== "all" && !MEMBERSHIP_PLAN_KEYS.includes(plan)) throw new ApiError(400, "Invalid plan filter.");
  if (!SOURCE_FILTERS.includes(source)) throw new ApiError(400, "Invalid source filter.");
  if (!Object.hasOwn(DATE_FIELDS, dateField)) throw new ApiError(400, "Invalid date filter.");
  if (!Object.hasOwn(SORT_FIELDS, sortField) || !["asc", "desc"].includes(sortDirection) || extra !== undefined) {
    throw new ApiError(400, "Invalid sort order.");
  }

  let range = null;
  if (from || to) {
    if (!from || !to) throw new ApiError(400, "Select both From and To dates.");
    const start = parseIndiaDate(from, "From date");
    const end = parseIndiaDate(to, "To date");
    if (start > end) throw new ApiError(400, "From date must be on or before To date.");
    range = { start, endExclusive: new Date(end.getTime() + DAY_MS) };
  }

  return {
    q,
    status,
    plan,
    source,
    dateField,
    from,
    to,
    range,
    sortField,
    sortDirection,
    page: paginate ? integerParam(query, "page", 1, 1, 100000) : 1,
    limit: paginate ? integerParam(query, "limit", 20, 1, MEMBERSHIP_PAGE_LIMIT) : MEMBERSHIP_EXPORT_LIMIT,
  };
}

// Mobile numbers live on the customer, so a search resolves matching
// customers first. Names are matched on both copies (membership + customer).
async function searchMatch(q) {
  if (!q) return null;
  const pattern = new RegExp(escapeRegex(q), "i");
  const conditions = [{ membershipId: pattern }, { customerName: pattern }, { createdByName: pattern }];
  let digits = q.replace(/[\s()+-]/g, "");
  let customerFilter;
  if (/^\d{3,}$/.test(digits)) {
    if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
    if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
    customerFilter = { mobileNumber: new RegExp(escapeRegex(digits)) };
  } else {
    customerFilter = { $or: [{ customerName: pattern }, { email: pattern }] };
  }
  const customers = await Customer.find(customerFilter).select("_id").limit(2000).lean();
  if (customers.length) conditions.push({ customerId: { $in: customers.map(({ _id }) => _id) } });
  return { $or: conditions };
}

async function filterStages(filters, now) {
  const firstMatch = {};
  if (filters.plan !== "all") firstMatch.plan = filters.plan;
  if (filters.source !== "all") firstMatch.createdBy = filters.source;
  const search = await searchMatch(filters.q);
  if (search) Object.assign(firstMatch, search);

  const secondMatch = {};
  if (filters.status === "expiring") {
    secondMatch._status = "active";
    secondMatch.expiresAt = { $lte: new Date(now.getTime() + MEMBERSHIP_EXPIRING_SOON_DAYS * DAY_MS) };
  } else if (filters.status !== "all") {
    secondMatch._status = filters.status;
  }
  if (filters.range) {
    const field = DATE_FIELDS[filters.dateField];
    const existing = secondMatch[field] || {};
    secondMatch[field] = { ...existing, $gte: filters.range.start, $lt: filters.range.endExclusive };
  }

  return [
    ...(Object.keys(firstMatch).length ? [{ $match: firstMatch }] : []),
    { $addFields: computedFields(now) },
    ...(Object.keys(secondMatch).length ? [{ $match: secondMatch }] : []),
  ];
}

function computedFields(now) {
  return {
    _status: membershipStatusExpression(now),
    // Older records may lack paidAt; activation is when they were paid for.
    _paidAt: { $cond: [isDateExpression("$payment.paidAt"), "$payment.paidAt", "$activatedAt"] },
  };
}

// Only display fields ever leave the users/customers collections.
function lookupOne(from, localField, projection, as) {
  return { $lookup: {
    from,
    let: { id: `$${localField}` },
    pipeline: [
      { $match: { $expr: { $eq: ["$_id", "$$id"] } } },
      { $limit: 1 },
      { $project: projection },
    ],
    as,
  } };
}

function relatedLookups({ includeRevoker = false } = {}) {
  const userFields = { fullName: 1, role: 1 };
  return [
    lookupOne(Customer.collection.collectionName, "customerId", {
      customerName: 1, mobileNumber: 1, email: 1, status: 1, createdAt: 1,
    }, "_customer"),
    lookupOne(User.collection.collectionName, "createdByUser", userFields, "_creator"),
    ...(includeRevoker ? [lookupOne(User.collection.collectionName, "revokedBy", userFields, "_revoker")] : []),
    { $addFields: {
      _customer: { $arrayElemAt: ["$_customer", 0] },
      _creator: { $arrayElemAt: ["$_creator", 0] },
      ...(includeRevoker && { _revoker: { $arrayElemAt: ["$_revoker", 0] } }),
    } },
  ];
}

// ---------- Serialisation ----------

export function serializeMembership(doc, now = new Date()) {
  const plan = membershipPlan(doc.plan);
  const status = doc._status || membershipLifecycleStatus(doc, now);
  const totalSaved = money(doc.totalSaved) ?? 0;
  const customer = doc._customer;
  const expiresAt = isDate(doc.expiresAt) ? doc.expiresAt : null;
  const open = ["active", "scheduled"].includes(status) && expiresAt;
  const paidAt = isDate(doc.payment?.paidAt) ? doc.payment.paidAt : isDate(doc.activatedAt) ? doc.activatedAt : null;

  return {
    id: String(doc._id),
    membershipId: doc.membershipId || null,
    status,
    statusReason: status === "inactive" ? inactiveReason(doc) : null,
    expiringSoon: status === "active" && expiresAt.getTime() - now.getTime() <= MEMBERSHIP_EXPIRING_SOON_DAYS * DAY_MS,
    daysLeft: open ? Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS)) : 0,
    plan: doc.plan || null,
    planLabel: plan?.label || null,
    customer: {
      id: doc.customerId ? String(doc.customerId) : null,
      name: customer?.customerName || doc.customerName || null,
      mobileNumber: customer?.mobileNumber || null,
      email: customer?.email || null,
      found: Boolean(customer),
    },
    createdBy: doc.createdBy || null,
    createdByName: doc.createdByName || doc._creator?.fullName || null,
    createdByUser: doc.createdByUser
      ? {
          id: String(doc.createdByUser),
          name: doc._creator?.fullName || null,
          role: doc._creator?.role || null,
        }
      : null,
    activatedAt: iso(doc.activatedAt),
    expiresAt: iso(expiresAt),
    createdAt: iso(doc.createdAt),
    updatedAt: iso(doc.updatedAt),
    totalSaved,
    annualCap: plan?.annualCap ?? null,
    remainingAnnualCap: plan ? Math.max(0, roundMoney(plan.annualCap - totalSaved)) : null,
    payment: {
      amount: money(doc.payment?.amount),
      method: typeof doc.payment?.paymentMethod === "string" ? doc.payment.paymentMethod.toLowerCase() : null,
      status: doc.payment?.status || null,
      paidAt: iso(paidAt),
    },
    revocation: status === "revoked"
      ? {
          revokedAt: iso(doc.revokedAt),
          revokedByName: doc.revokedByName || doc._revoker?.fullName || null,
          reason: doc.revokeReason || null,
        }
      : null,
  };
}

function serializeBreakdown(breakdown) {
  if (!breakdown || typeof breakdown !== "object" || Array.isArray(breakdown)) return {};
  return Object.fromEntries(
    Object.entries(breakdown)
      .map(([key, value]) => [key, money(value)])
      .filter(([, value]) => value !== null && value > 0),
  );
}

// ---------- Reads ----------

export async function listMemberships(filters, now = new Date()) {
  const direction = filters.sortDirection === "asc" ? 1 : -1;
  const sort = { [SORT_FIELDS[filters.sortField]]: direction, _id: direction };
  const skip = (filters.page - 1) * filters.limit;
  const [result] = await Membership.aggregate([
    ...(await filterStages(filters, now)),
    { $facet: {
      rows: [{ $sort: sort }, { $skip: skip }, { $limit: filters.limit }, ...relatedLookups()],
      total: [{ $count: "value" }],
    } },
  ]);
  const total = result?.total?.[0]?.value || 0;
  return {
    rows: (result?.rows || []).map((doc) => serializeMembership(doc, now)),
    pagination: {
      page: filters.page,
      limit: filters.limit,
      total,
      pages: Math.max(1, Math.ceil(total / filters.limit)),
    },
  };
}

export async function exportMemberships(filters, now = new Date()) {
  const direction = filters.sortDirection === "asc" ? 1 : -1;
  const docs = await Membership.aggregate([
    ...(await filterStages(filters, now)),
    { $sort: { [SORT_FIELDS[filters.sortField]]: direction, _id: direction } },
    { $limit: MEMBERSHIP_EXPORT_LIMIT + 1 },
    ...relatedLookups({ includeRevoker: true }),
  ]);
  if (docs.length > MEMBERSHIP_EXPORT_LIMIT) {
    throw new ApiError(
      413,
      `More than ${MEMBERSHIP_EXPORT_LIMIT.toLocaleString("en-IN")} memberships match. Narrow the filters and export again.`,
    );
  }
  return docs.map((doc) => serializeMembership(doc, now));
}

function indiaMonthStart(year, month) {
  const normalized = new Date(Date.UTC(year, month - 1, 1));
  const key = `${normalized.getUTCFullYear()}-${String(normalized.getUTCMonth() + 1).padStart(2, "0")}`;
  return { key, start: parseIndiaDate(`${key}-01`, "month") };
}

export async function membershipSummary(now = new Date()) {
  const [year, month] = currentIndiaDate(now).split("-").map(Number);
  const thisMonth = indiaMonthStart(year, month);
  const nextMonth = indiaMonthStart(year, month + 1);
  const months = Array.from({ length: 12 }, (_, index) => indiaMonthStart(year, month - 11 + index));
  const expiringBy = new Date(now.getTime() + MEMBERSHIP_EXPIRING_SOON_DAYS * DAY_MS);
  const isPaid = { $eq: ["$payment.status", "completed"] };
  const amount = { $cond: [{ $isNumber: "$payment.amount" }, "$payment.amount", 0] };

  const [result] = await Membership.aggregate([
    { $addFields: {
      ...computedFields(now),
      _paid: isPaid,
      _amount: amount,
      _saved: { $cond: [{ $isNumber: "$totalSaved" }, "$totalSaved", 0] },
      _method: { $toLower: { $ifNull: ["$payment.paymentMethod", "unknown"] } },
    } },
    { $facet: {
      statuses: [{ $group: { _id: "$_status", count: { $sum: 1 } } }],
      expiring: [{ $match: { _status: "active", expiresAt: { $lte: expiringBy } } }, { $count: "value" }],
      revenue: [
        { $match: { _paid: true } },
        { $group: { _id: null, amount: { $sum: "$_amount" }, count: { $sum: 1 } } },
      ],
      thisMonth: [
        { $match: { _paid: true, _paidAt: { $gte: thisMonth.start, $lt: nextMonth.start } } },
        { $group: { _id: null, amount: { $sum: "$_amount" }, count: { $sum: 1 } } },
      ],
      savings: [{ $group: {
        _id: null,
        total: { $sum: "$_saved" },
        active: { $sum: { $cond: [{ $eq: ["$_status", "active"] }, "$_saved", 0] } },
      } }],
      plans: [{ $group: {
        _id: "$plan",
        total: { $sum: 1 },
        active: { $sum: { $cond: [{ $eq: ["$_status", "active"] }, 1, 0] } },
        revenue: { $sum: { $cond: ["$_paid", "$_amount", 0] } },
        saved: { $sum: "$_saved" },
      } }],
      sources: [{ $group: {
        _id: "$createdBy",
        total: { $sum: 1 },
        active: { $sum: { $cond: [{ $eq: ["$_status", "active"] }, 1, 0] } },
      } }],
      methods: [
        { $match: { _paid: true } },
        { $group: { _id: "$_method", count: { $sum: 1 }, amount: { $sum: "$_amount" } } },
        { $sort: { amount: -1 } },
      ],
      monthly: [
        { $match: { _paid: true, _paidAt: { $gte: months[0].start, $lt: nextMonth.start } } },
        { $group: {
          _id: { $dateToString: { date: "$_paidAt", format: "%Y-%m", timezone: "Asia/Kolkata" } },
          count: { $sum: 1 },
          amount: { $sum: "$_amount" },
        } },
      ],
    } },
  ]);

  const statusCounts = Object.fromEntries(MEMBERSHIP_STATUSES.map((status) => [status, 0]));
  for (const { _id, count } of result.statuses) if (Object.hasOwn(statusCounts, _id)) statusCounts[_id] = count;
  const byPlan = new Map(result.plans.map((row) => [row._id, row]));
  const bySource = new Map(result.sources.map((row) => [row._id, row]));
  const byMonth = new Map(result.monthly.map((row) => [row._id, row]));
  const sourceRow = (key) => ({ total: bySource.get(key)?.total || 0, active: bySource.get(key)?.active || 0 });

  return {
    generatedAt: now.toISOString(),
    month: thisMonth.key,
    expiringSoonDays: MEMBERSHIP_EXPIRING_SOON_DAYS,
    totals: {
      all: Object.values(statusCounts).reduce((sum, count) => sum + count, 0),
      ...statusCounts,
      expiringSoon: result.expiring[0]?.value || 0,
    },
    revenue: {
      total: roundMoney(result.revenue[0]?.amount || 0),
      count: result.revenue[0]?.count || 0,
      thisMonth: roundMoney(result.thisMonth[0]?.amount || 0),
      thisMonthCount: result.thisMonth[0]?.count || 0,
    },
    savings: {
      total: roundMoney(result.savings[0]?.total || 0),
      active: roundMoney(result.savings[0]?.active || 0),
    },
    plans: MEMBERSHIP_PLAN_CATALOG.map((plan) => ({
      ...plan,
      total: byPlan.get(plan.key)?.total || 0,
      active: byPlan.get(plan.key)?.active || 0,
      revenue: roundMoney(byPlan.get(plan.key)?.revenue || 0),
      saved: roundMoney(byPlan.get(plan.key)?.saved || 0),
    })),
    sources: {
      customer_app: sourceRow("customer_app"),
      operation_app: sourceRow("operation_app"),
      unknown: {
        total: result.sources
          .filter(({ _id }) => !["customer_app", "operation_app"].includes(_id))
          .reduce((sum, row) => sum + row.total, 0),
        active: result.sources
          .filter(({ _id }) => !["customer_app", "operation_app"].includes(_id))
          .reduce((sum, row) => sum + row.active, 0),
      },
    },
    paymentMethods: result.methods.map(({ _id, count, amount: total }) => ({
      method: _id,
      count,
      amount: roundMoney(total),
    })),
    monthly: months.map(({ key }) => ({
      month: key,
      count: byMonth.get(key)?.count || 0,
      amount: roundMoney(byMonth.get(key)?.amount || 0),
    })),
  };
}

function parseMembershipObjectId(id) {
  if (typeof id !== "string" || !OBJECT_ID.test(id)) throw new ApiError(400, "Invalid membership.");
  return new mongoose.Types.ObjectId(id);
}

function mobileVariants(mobileNumber) {
  return [mobileNumber, `91${mobileNumber}`, `+91${mobileNumber}`, `+91 ${mobileNumber}`, `0${mobileNumber}`];
}

export async function getMembershipDetail(id, now = new Date()) {
  const _id = parseMembershipObjectId(id);
  const [doc] = await Membership.aggregate([
    { $match: { _id } },
    { $addFields: computedFields(now) },
    ...relatedLookups({ includeRevoker: true }),
  ]);
  if (!doc) throw new ApiError(404, "Membership not found.");

  const membership = serializeMembership(doc, now);
  const mobileNumber = normalizeMobileNumber(doc._customer?.mobileNumber || "");
  // Bookings from every app store the discount in payment.membershipDiscount;
  // customer and Operation App bookings may also copy it to the top level.
  const bookings = mobileNumber
    ? await Booking.aggregate([
        { $match: {
          mobileNumber: { $in: mobileVariants(mobileNumber) },
          isDeleted: { $ne: true },
          $or: [{ "payment.membershipDiscount": { $gt: 0 } }, { membershipDiscount: { $gt: 0 } }],
        } },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: 100 },
        { $project: {
          bookingCode: 1,
          vehicleName: 1,
          vehicleNumber: 1,
          fromDate: 1,
          toDate: 1,
          status: 1,
          bookingSource: 1,
          createdAt: 1,
          discount: { $max: [
            { $cond: [{ $isNumber: "$payment.membershipDiscount" }, "$payment.membershipDiscount", 0] },
            { $cond: [{ $isNumber: "$membershipDiscount" }, "$membershipDiscount", 0] },
          ] },
          amount: { $ifNull: ["$payment.totalAmount", "$totalAmount"] },
        } },
      ])
    : [];

  const plan = membershipPlan(doc.plan);
  return {
    ...membership,
    customer: {
      ...membership.customer,
      status: doc._customer?.status || null,
      since: iso(doc._customer?.createdAt),
    },
    payment: {
      ...membership.payment,
      recordedPaidAt: iso(doc.payment?.paidAt),
      breakdown: serializeBreakdown(doc.payment?.paymentBreakdown),
      upiLastFour: doc.payment?.upiLastFour || null,
      paymentId: doc.payment?.paymentId || null,
      transactionId: doc.payment?.transactionId || null,
    },
    revocation: membership.revocation && {
      ...membership.revocation,
      revokedBy: doc.revokedBy
        ? { id: String(doc.revokedBy), name: doc._revoker?.fullName || null, role: doc._revoker?.role || null }
        : null,
    },
    terms: plan
      ? {
          price: plan.price,
          discountRate: plan.discountRate,
          tripCap: plan.tripCap,
          annualCap: plan.annualCap,
        }
      : null,
    bookings: bookings.map((booking) => ({
      id: String(booking._id),
      bookingCode: booking.bookingCode || null,
      vehicleName: booking.vehicleName || null,
      vehicleNumber: booking.vehicleNumber || null,
      fromDate: iso(booking.fromDate),
      toDate: iso(booking.toDate),
      status: booking.status || null,
      bookingSource: booking.bookingSource || null,
      createdAt: iso(booking.createdAt),
      discount: money(booking.discount) ?? 0,
      amount: money(booking.amount),
    })),
    bookingsDiscountTotal: roundMoney(bookings.reduce((sum, booking) => sum + (money(booking.discount) || 0), 0)),
    bookingsLimited: bookings.length === 100,
  };
}

// ---------- Customer lookup for a sale ----------

async function findSingleCustomer(mobileInput) {
  if (!normalizeMobileNumber(mobileInput)) throw new ApiError(400, "Enter a valid 10-digit mobile number.");
  const { mobileNumber, status, customer } = await findCustomerByMobile(mobileInput, {
    select: "customerName mobileNumber email status",
  });
  if (status === "ambiguous") throw new ApiError(409, MEMBERSHIP_AMBIGUITY_MESSAGE);
  return { mobileNumber, customer };
}

export async function lookupMembershipCustomer(mobileInput, now = new Date()) {
  const { mobileNumber, customer } = await findSingleCustomer(mobileInput);
  if (!customer) return { mobileNumber, customer: null, membership: null, eligible: false, reason: "customer_not_found" };

  const membership = await Membership.findOne({ customerId: customer._id }).lean();
  const block = membership ? renewalBlock(membership, now) : null;
  return {
    mobileNumber,
    customer: {
      id: String(customer._id),
      name: customer.customerName || null,
      mobileNumber: customer.mobileNumber,
      email: customer.email || null,
    },
    membership: membership ? serializeMembership(membership, now) : null,
    eligible: !block,
    reason: block ? "membership_blocks_sale" : membership ? "renewal" : "new",
    message: block,
  };
}

// ---------- Sell / renew ----------

function validateSale(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "Invalid membership details.");
  const { plan: planKey, amount, paymentMethod, upiLastFour, transactionId } = body;
  const plan = typeof planKey === "string" ? membershipPlan(planKey) : null;
  if (!plan) throw new ApiError(400, "Select a membership plan.");
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || roundMoney(amount) !== amount) {
    throw new ApiError(400, "Enter the amount received, up to 2 decimal places.");
  }
  if (amount > plan.price) {
    throw new ApiError(400, `The amount cannot be more than the ${plan.label} plan price.`);
  }
  if (!STAFF_MEMBERSHIP_PAYMENT_METHODS.includes(paymentMethod)) {
    throw new ApiError(400, "Select Cash, PhonePe or Google Pay as the payment method.");
  }
  const digital = paymentMethod !== "cash";
  if (digital && (typeof upiLastFour !== "string" || !/^\d{4}$/.test(upiLastFour))) {
    throw new ApiError(400, "Enter the last 4 digits of the UPI transaction.");
  }
  if (transactionId !== undefined && transactionId !== "" && (
    typeof transactionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9/_-]{3,63}$/.test(transactionId.trim())
  )) {
    throw new ApiError(400, "Transaction reference must be 4–64 letters, digits, '/', '_' or '-'.");
  }
  return {
    plan,
    amount,
    paymentMethod,
    upiLastFour: digital ? upiLastFour : undefined,
    transactionId: digital && transactionId ? transactionId.trim() : undefined,
  };
}

// Same shape as the Operation App's IDs: MEM + epoch ms + 3 random digits.
function newMembershipId(now) {
  return `MEM${now.getTime()}${String(crypto.randomInt(0, 1000)).padStart(3, "0")}`;
}

export async function sellMembership(body, user, now = new Date()) {
  const sale = validateSale(body);
  const { customer } = await findSingleCustomer(body.mobileNumber);
  if (!customer) {
    throw new ApiError(404, "No customer app account uses this mobile number. Ask the customer to sign up in the MySawari app first.");
  }

  const expiresAt = new Date(now);
  expiresAt.setFullYear(expiresAt.getFullYear() + MEMBERSHIP_VALIDITY_YEARS);
  const fields = {
    customerName: customer.customerName || null,
    // The shared schema only allows the two app channels; staff sales are
    // operations sales, and createdByUser records exactly who made them.
    createdBy: "operation_app",
    createdByUser: user._id,
    createdByName: user.fullName,
    plan: sale.plan.key,
    activatedAt: now,
    expiresAt,
    totalSaved: 0,
    payment: {
      amount: sale.amount,
      paymentMethod: sale.paymentMethod,
      paymentBreakdown: {
        cash: 0,
        phonePe: 0,
        gpay: 0,
        razorpay: 0,
        [PAYMENT_BREAKDOWN_FIELD[sale.paymentMethod]]: sale.amount,
      },
      ...(sale.upiLastFour && { upiLastFour: sale.upiLastFour }),
      ...(sale.transactionId && { transactionId: sale.transactionId }),
      status: "completed",
      paidAt: now,
    },
  };

  const existing = await Membership.findOne({ customerId: customer._id }).lean();
  if (!existing) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const created = await Membership.create({
          membershipId: newMembershipId(now),
          customerId: customer._id,
          ...fields,
        });
        return { membership: created.toObject(), renewed: false };
      } catch (error) {
        if (error?.code !== 11000) throw error;
        if (error.keyPattern?.customerId || error.keyValue?.customerId) {
          throw new ApiError(409, "This customer's membership changed while you were saving. Refresh and try again.");
        }
      }
    }
    throw new ApiError(409, "Could not allocate a membership ID. Please try again.");
  }

  const block = renewalBlock(existing, now);
  if (block) throw new ApiError(409, block);

  // One document per customer (unique customerId): a renewal replaces the term
  // and payment in place, as the customer app does, and resets savings.
  const renewed = await Membership.findOneAndUpdate(
    renewableFilter(existing._id, now),
    {
      $set: { ...fields, ...(!existing.membershipId && { membershipId: newMembershipId(now) }) },
      $unset: { revokedAt: "", revokedBy: "", revokedByName: "", revokeReason: "" },
    },
    { new: true, lean: true },
  );
  if (!renewed) {
    throw new ApiError(409, "This customer's membership changed while you were saving. Refresh and try again.");
  }
  return { membership: renewed, renewed: true };
}

// ---------- Revoke ----------

export async function revokeMembership(id, body, user, now = new Date()) {
  const _id = parseMembershipObjectId(id);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 5 || reason.length > 300) {
    throw new ApiError(400, "Enter a reason for revoking (5–300 characters).");
  }
  // Same effect as the Operation App's cancel: the record stays and its expiry
  // moves to now. Anything with a future expiry can be ended.
  const revoked = await Membership.findOneAndUpdate(
    { _id, expiresAt: { $gt: now } },
    { $set: {
      expiresAt: now,
      revokedAt: now,
      revokedBy: user._id,
      revokedByName: user.fullName,
      revokeReason: reason,
    } },
    { new: true, lean: true },
  );
  if (!revoked) {
    const exists = await Membership.exists({ _id });
    if (!exists) throw new ApiError(404, "Membership not found.");
    throw new ApiError(409, "This membership has already ended.");
  }
  return revoked;
}
