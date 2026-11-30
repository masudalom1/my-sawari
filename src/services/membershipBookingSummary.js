import Booking from "../models/booking.model.js";
import PaymentHistory from "../models/paymentHistory.model.js";
import { PAYMENT_RECEIPT_TYPES } from "../../shared/paymentReporting.mjs";

// These are the persisted operations/customer-app booking states. Checkout
// holds (pending), deleted documents and unknown states are not valid bookings.
const BOOKING_STATUSES = ["confirmed", "handover_pending", "vehicle_handover", "active", "ongoing", "completed"];
const positiveNumber = (path) => ({ $and: [{ $isNumber: path }, { $gt: [path, 0] }, { $lt: [path, Infinity] }] });
const number = (path) => ({ $convert: { input: path, to: "double", onError: 0, onNull: 0 } });
const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

// Shared by the global summary and the selected membership's paged history.
// Only recorded ledger receipts/refunds contribute revenue.
export function membershipBookingPaymentStages() {
  // Same amount policy as revenuePaymentAmount / Revenue: prefer a positive
  // recorded amount, otherwise the existing cash/PhonePe/Razorpay breakdown.
  // These payments already reflect discounts. Never subtract discounts again,
  // add booking estimates/balances, or sum amount AND its channel breakdown.
  const amount = number("$amount");
  const revenueAmount = { $cond: [
    { $gt: [amount, 0] }, amount,
    { $add: ["cash", "phonePe", "razorpay"].map((channel) => number(`$paymentBreakdown.${channel}`)) },
  ] };

  return [
    { $set: { _paymentBookingIds: ["$_id", { $toString: "$_id" }] } },
    { $lookup: {
      from: PaymentHistory.collection.collectionName,
      localField: "_paymentBookingIds",
      foreignField: "bookingId",
      pipeline: [
        { $match: { type: { $in: [...PAYMENT_RECEIPT_TYPES, "refund"] } } },
        // A ledger document is matched once even for legacy string references.
        // Do not deduplicate on transactionId: it can be only four UPI digits,
        // and different legitimate payments can share those digits.
        { $project: { type: 1, amount: revenueAmount } },
        { $group: {
          _id: null,
          gross: { $sum: { $cond: [{ $ne: ["$type", "refund"] }, "$amount", 0] } },
          refunds: { $sum: { $cond: [{ $eq: ["$type", "refund"] }, "$amount", 0] } },
          records: { $sum: 1 },
        } },
      ],
      as: "_payments",
    } },
    { $set: { _payments: { $arrayElemAt: ["$_payments", 0] } } },
  ];
}

export function membershipBookingSummaryPipeline() {
  return [
    { $match: {
      isDeleted: { $ne: true },
      status: { $in: [...BOOKING_STATUSES, "cancelled"] },
      $or: [{ "payment.membershipDiscount": { $gt: 0 } }, { membershipDiscount: { $gt: 0 } }],
    } },
    // The customer app mirrors the same benefit in both locations. Match its
    // nullish precedence: an explicit nested zero must not become a benefit.
    { $match: { $expr: positiveNumber({ $ifNull: ["$payment.membershipDiscount", "$membershipDiscount"] }) } },
    { $project: { _id: 1, status: 1 } },
    ...membershipBookingPaymentStages(),
    { $set: { _valid: { $in: ["$status", BOOKING_STATUSES] } } },
    { $group: {
      _id: null,
      count: { $sum: { $cond: ["$_valid", 1, 0] } },
      // Revenue records cancellation receipts/refunds too; retain that policy.
      // A cancelled booking is excluded from count, but any retained payment
      // still contributes its net amount, as it does in the Revenue module.
      gross: { $sum: "$_payments.gross" },
      refunds: { $sum: "$_payments.refunds" },
      withoutRecordedPayments: { $sum: { $cond: [
        { $and: ["$_valid", { $eq: [{ $ifNull: ["$_payments.records", 0] }, 0] }] }, 1, 0,
      ] } },
    } },
  ];
}

export async function membershipBookingSummary() {
  // One server-side aggregation, no customer/current-membership join: a
  // renewal, expiry, deleted customer or changed phone must not erase usage.
  const [totals] = await Booking.aggregate(membershipBookingSummaryPipeline());
  const gross = totals?.gross || 0;
  const refunds = totals?.refunds || 0;
  return {
    count: totals?.count || 0,
    usageBasis: "positive_recorded_membership_discount",
    revenue: {
      total: roundMoney(gross - refunds),
      gross: roundMoney(gross),
      refunds: roundMoney(refunds),
      basis: "recorded_payments_less_refunds",
      withoutRecordedPayments: totals?.withoutRecordedPayments || 0,
    },
  };
}
