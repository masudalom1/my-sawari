import mongoose from "mongoose";
import Booking from "../models/booking.model.js";
import Lead from "../models/lead.model.js";
import Handover from "../models/handover.model.js";
import { membershipBookingPaymentStages } from "./membershipBookingSummary.js";

export const MEMBERSHIP_BOOKING_MATCH_NOTE = "Membership-discount bookings matched within this validity period. Exact membership reference was not recorded.";
const STATUSES = ["confirmed", "handover_pending", "vehicle_handover", "active", "ongoing", "completed", "cancelled"];
const isDate = (value) => value instanceof Date && Number.isFinite(value.getTime());
const objectId = (value) => /^[a-f\d]{24}$/i.test(String(value || "")) ? new mongoose.Types.ObjectId(String(value)) : null;
const money = (value) => typeof value === "number" && Number.isFinite(value) ? Math.round((value + Number.EPSILON) * 100) / 100 : null;
const text = (value) => typeof value === "string" && value.trim() ? value : null;

function unavailable(reason = "membership_link_not_recorded") {
  return {
    bookingsAssociation: { status: "unavailable", reason }, bookings: [],
    bookingsDiscountTotal: null, bookingsSummary: null, bookingsLimited: false, bookingsPagination: null,
  };
}

// Verified writer: lead.controller.createBookings prices/credits the benefit
// and creates the dashboard booking in the SAME transaction. Its server
// createdAt represents application; updateBooking never reprices this discount.
// Customer checkout holds apply benefits at confirmation, not creation. Their
// mirrored top-level discount excludes them even after dashboard hydration.
function verifiedApplication() {
  return { $and: [
    { $eq: ["$bookingSource", "dashboard"] }, { $eq: [{ $type: "$membershipDiscount" }, "missing"] },
    { $eq: [{ $type: "$company" }, "objectId"] }, { $eq: [{ $type: "$createdBy" }, "objectId"] },
    { $eq: [{ $type: "$createdAt" }, "date"] }, { $isNumber: "$payment.membershipDiscount" },
    { $gt: ["$payment.membershipDiscount", 0] }, { $lt: ["$payment.membershipDiscount", Infinity] },
  ] };
}

export function membershipBookingHistoryPipeline(membership, { page = 1, limit = 25, leadIds } = {}) {
  const customerId = objectId(membership.customerId);
  const withinTerm = { $match: { _verified: true, createdAt: { $gte: membership.activatedAt, $lt: membership.expiresAt } } };
  return [
    { $match: {
      isDeleted: { $ne: true }, status: { $in: STATUSES },
      ...(leadIds ? { $or: [{ customerId }, { customer: customerId }, { lead: { $in: leadIds } }] } : {}),
    } },
    { $lookup: {
      from: Lead.collection.collectionName, localField: "lead", foreignField: "_id",
      pipeline: [{ $project: { customerId: 1, company: 1 } }], as: "_lead",
    } },
    { $set: { _lead: { $arrayElemAt: ["$_lead", 0] } } },
    { $set: {
      // Existing legacy Customer ObjectId relationships and schema-backed
      // Lead.customerId only. Contacts never participate in this query.
      _customerIds: { $filter: {
        input: [{ $ifNull: ["$customerId", null] }, { $ifNull: ["$customer", null] }, { $ifNull: ["$_lead.customerId", null] }],
        as: "id", cond: { $ne: ["$$id", null] },
      } },
    } },
    { $match: { $expr: { $and: [
      { $gt: [{ $size: "$_customerIds" }, 0] },
      { $allElementsTrue: [{ $map: { input: "$_customerIds", as: "id", in: { $eq: ["$$id", customerId] } } }] },
      { $or: [
        { $eq: [{ $ifNull: ["$_lead._id", null] }, null] },
        { $eq: ["$_lead.company", "$company"] },
      ] },
    ] } } },
    { $set: { _verified: verifiedApplication() } },
    // One row per Booking _id; multiple agreeing ID links do not duplicate it.
    { $facet: {
      coverage: [
        { $group: { _id: null, identified: { $sum: 1 },
          benefits: { $sum: { $cond: [{ $or: [
            { $not: [{ $in: [{ $ifNull: ["$payment.membershipDiscount", 0] }, [0, null]] }] },
            { $not: [{ $in: [{ $ifNull: ["$membershipDiscount", 0] }, [0, null]] }] },
          ] }, 1, 0] } },
          verifiable: { $sum: { $cond: ["$_verified", 1, 0] } },
        } },
      ],
      totals: [
        withinTerm,
        ...membershipBookingPaymentStages(),
        { $group: {
          _id: null, count: { $sum: 1 }, discount: { $sum: "$payment.membershipDiscount" },
          gross: { $sum: "$_payments.gross" }, refunds: { $sum: "$_payments.refunds" },
          withPayments: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$_payments.records", 0] }, 0] }, 1, 0] } },
        } },
      ],
      rows: [
        withinTerm,
        { $sort: { createdAt: -1, _id: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit },
        { $lookup: {
          from: Handover.collection.collectionName, localField: "handover", foreignField: "_id",
          pipeline: [{ $project: { bookingId: 1, "payment.billSummary.totalAmount": 1, "payment.paymentStatus": 1 } }],
          as: "_handover",
        } },
        { $set: { _handover: { $arrayElemAt: ["$_handover", 0] } } },
        { $project: {
          bookingCode: 1, createdAt: 1, fromDate: 1, toDate: 1, serviceType: 1, status: 1,
          vehicleName: 1, vehicleNumber: 1, _handover: 1,
          "payment.totalAmount": 1, "payment.membershipDiscount": 1, "payment.bookingAmountPaid": 1,
          "payment.billSummary.totalAmount": 1, "payment.paymentStatus": 1,
        } },
      ],
    } },
  ];
}

export async function membershipBookingHistory(membership, pagination = {}) {
  if (!objectId(membership.customerId)) return unavailable("customer_reference_unavailable");
  if (!isDate(membership.activatedAt) || !isDate(membership.expiresAt) || membership.activatedAt >= membership.expiresAt) {
    return unavailable("membership_validity_unavailable");
  }
  const { page = 1, limit = 25 } = pagination;
  // Bound the history aggregation to actual stored ID relationships before
  // looking up Lead snapshots. This is two queries, never one query per row.
  const leads = await Lead.find({ customerId: objectId(membership.customerId) }).select("_id").lean();
  const [result] = await Booking.aggregate(membershipBookingHistoryPipeline(membership, { page, limit, leadIds: leads.map((lead) => lead._id) }));
  const totals = result?.totals[0];
  const total = totals?.count || 0;
  const coverage = result?.coverage[0];
  const identified = coverage?.identified || 0;
  const unresolved = Math.max(0, (coverage?.benefits || 0) - (coverage?.verifiable || 0));
  // No result is not proof of no usage when known benefits lack application
  // provenance/time, or there is no stored customer relationship at all.
  if (!total && (unresolved || (!identified && await Booking.exists({ isDeleted: { $ne: true } })))) return unavailable();
  const gross = money(totals?.gross || 0), refunds = money(totals?.refunds || 0);
  const withPayments = totals?.withPayments || 0;
  return {
    bookingsMembershipId: String(membership._id),
    bookingsAssociation: {
      status: "inferred", reason: "customer_benefit_validity_match", note: MEMBERSHIP_BOOKING_MATCH_NOTE,
      customerRelationship: "stored_customer_id", benefitTimestamp: "dashboard_booking_created_at",
      unresolvedBenefits: unresolved,
    },
    bookings: (result?.rows || []).map((row) => {
      // Same stored-bill precedence as getBookingDetails. A dangling/mismatched
      // handover never supplies another booking's financial values.
      const handover = row._handover && String(row._handover.bookingId) === String(row._id) ? row._handover : null;
      const handoverTotal = money(handover?.payment?.billSummary?.totalAmount);
      const bookingTotal = money(row.payment?.billSummary?.totalAmount);
      return {
        id: String(row._id), bookingCode: text(row.bookingCode),
        createdAt: row.createdAt.toISOString(), benefitAppliedAt: row.createdAt.toISOString(),
        fromDate: isDate(row.fromDate) ? row.fromDate.toISOString() : null,
        toDate: isDate(row.toDate) ? row.toDate.toISOString() : null,
        serviceType: text(row.serviceType), status: row.status,
        vehicle: { name: text(row.vehicleName), number: text(row.vehicleNumber) },
        amount: money(row.payment?.totalAmount), membershipDiscount: money(row.payment?.membershipDiscount),
        // Already discounted saved bill: never subtract the benefit again or
        // label the advance/security deposit as the final booking amount.
        finalAmount: handoverTotal ?? bookingTotal,
        finalAmountBasis: handoverTotal !== null ? "handover_bill" : bookingTotal !== null ? "booking_bill" : null,
        paymentStatus: text(handover?.payment?.paymentStatus) || text(row.payment?.paymentStatus),
        advancePaid: money(row.payment?.bookingAmountPaid), matchType: "customer_benefit_validity",
      };
    }),
    bookingsSummary: {
      totalBookings: total, membershipDiscount: money(totals?.discount || 0),
      revenue: {
        total: total && !withPayments ? null : money(gross - refunds), gross, refunds,
        basis: "recorded_payments_less_refunds", withoutRecordedPayments: total - withPayments,
      },
    },
    bookingsDiscountTotal: money(totals?.discount || 0), bookingsLimited: total > limit,
    bookingsPagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
  };
}
