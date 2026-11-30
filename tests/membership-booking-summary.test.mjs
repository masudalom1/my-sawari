import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { paymentAmount } from "../src/utils/revenue.utils.js";

let ctx, api, Booking, PaymentHistory, service;
const bookings = [];
const payments = [];

before(async () => {
  ctx = await startTestApp();
  Booking = (await import("../src/models/booking.model.js")).default;
  PaymentHistory = (await import("../src/models/paymentHistory.model.js")).default;
  service = await import("../src/services/membershipBookingSummary.js");
  const account = await createUserAndLogin(ctx.base);
  api = client(ctx.base, account.token);
  // Existing foreign-key index, created only in the isolated test database.
  await PaymentHistory.collection.createIndex({ bookingId: 1, createdAt: -1 });
});
after(async () => { await ctx?.stop(); });

function booking(fields = {}) {
  const doc = {
    _id: new ctx.mongoose.Types.ObjectId(), status: "completed", isDeleted: false,
    customerName: "Historical customer", mobileNumber: "9000000000",
    payment: { totalAmount: 999999, membershipDiscount: 100 }, ...fields,
  };
  bookings.push(doc);
  return doc;
}
function payment(doc, amount, fields = {}) {
  const row = { _id: new ctx.mongoose.Types.ObjectId(), bookingId: doc._id, amount, type: "booking", ...fields };
  payments.push(row);
  return row;
}

test("empty booking collection returns real zeros without relying on memberships", async () => {
  const response = await api("GET", "/memberships/summary");
  assert.equal(response.status, 200);
  assert.equal(response.json.data.totals.all, 0);
  assert.equal(response.json.data.totalMembershipBookingRevenue, 0);
  assert.equal(response.json.data.totalMembershipBookings, 0);
  assert.deepEqual(response.json.data.bookings, {
    count: 0, usageBasis: "positive_recorded_membership_discount",
    revenue: { total: 0, gross: 0, refunds: 0, basis: "recorded_payments_less_refunds", withoutRecordedPayments: 0 },
  });
});

test("summary counts unique valid benefit bookings and nets recorded payments/refunds", async () => {
  const partial = booking({ status: "active", payment: { totalAmount: 1000, discountAmount: 150, membershipDiscount: 100, balanceAmount: 250 } });
  // Identical UPI suffixes are not duplicate transaction identities. Two real
  // instalments count once each; neither amount is multiplied by the booking.
  payment(partial, 250, { transactionId: "1234", paymentBreakdown: { cash: 100, phonePe: 150 } });
  payment(partial, 500, { transactionId: "1234" });
  payment(partial, 50, { type: "refund" });

  const legacy = booking({ payment: { totalAmount: 999999 }, membershipDiscount: 200 });
  payment(legacy, 0, { bookingId: String(legacy._id), paymentBreakdown: { cash: 40, phonePe: 60 } });
  payment(legacy, 100, { paymentMethod: "gpay", paymentBreakdown: { gpay: 100 } });
  payment(legacy, 9999, { type: "membership" }); // Subscription fees are not booking revenue.

  booking({ status: "confirmed" }); // Unpaid/missing ledger: counted, never estimated as revenue.
  const fullyRefunded = booking({ status: "cancelled" });
  payment(fullyRefunded, 300);
  payment(fullyRefunded, 300, { type: "refund" });
  const retained = booking({ status: "cancelled" });
  payment(retained, 300);
  payment(retained, 250, { type: "refund" });

  const mirrored = booking({ status: "ongoing", membershipDiscount: 40, payment: { membershipDiscount: 40 } });
  payment(mirrored, 90);
  const noCurrentMembership = booking({ status: "confirmed", mobileNumber: "old-phone", customerName: "Deleted customer" });
  payment(noCurrentMembership, 50);

  for (const fields of [
    { payment: { membershipDiscount: 0, discountAmount: 100 } },
    { payment: { discountAmount: 100 } },
    { status: "pending" }, { status: "unknown" }, { isDeleted: true },
    { membershipDiscount: 100, payment: { membershipDiscount: 0 } },
    { membershipDiscount: 100, payment: { membershipDiscount: -10 } },
    { payment: { membershipDiscount: "100" } },
    { payment: { membershipDiscount: null }, membershipDiscount: null },
  ]) payment(booking(fields), 99999);

  await Booking.collection.insertMany(bookings);
  await PaymentHistory.collection.insertMany(payments);
  const response = await api("GET", "/memberships/summary");
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.meta, { scope: "global" });
  assert.equal(response.json.data.totals.all, 0); // Never joined to current memberships.
  assert.equal(response.json.data.revenue.total, 0); // Existing membership-sales metric is unchanged.
  assert.equal(response.json.data.bookings.count, 5);
  assert.equal(response.json.data.totalMembershipBookingRevenue, 1090);
  assert.equal(response.json.data.totalMembershipBookings, 5);
  assert.deepEqual(response.json.data.bookings.revenue, {
    total: 1090, gross: 1690, refunds: 600,
    basis: "recorded_payments_less_refunds", withoutRecordedPayments: 1,
  });
  const serialized = JSON.stringify(response.json.data.bookings);
  for (const privateValue of ["9000000000", "Historical customer", "1234", String(partial._id)]) {
    assert.equal(serialized.includes(privateValue), false);
  }
});

test("recorded amount and breakdown fallbacks match the existing Revenue helper", async () => {
  const doc = booking();
  const examples = [
    { amount: 123.45 }, { amount: "25.50" }, { amount: null, paymentBreakdown: { cash: 10, phonePe: 20, razorpay: 30 } },
    { amount: 0, paymentBreakdown: { cash: 25, phonePe: 35, gpay: 40 } },
    { amount: 100, paymentBreakdown: { cash: 50, phonePe: 50 } },
    { amount: "invalid", paymentBreakdown: { razorpay: 75 } },
    { amount: 10, type: "refund" }, { amount: 0, paymentBreakdown: { gpay: 100 } },
  ];
  const rows = examples.map((entry) => ({ _id: new ctx.mongoose.Types.ObjectId(), bookingId: doc._id, type: "booking", ...entry }));
  await Booking.collection.insertOne(doc);
  await PaymentHistory.collection.insertMany(rows);
  const expected = examples.reduce((total, entry) => total + (entry.type === "refund" ? -1 : 1) * paymentAmount(entry), 0);
  const summary = await service.membershipBookingSummary();
  assert.equal(summary.count, 6);
  assert.equal(summary.revenue.total, 1090 + expected);
});

test("refund-only and zero-payment records are not described as missing ledger links", async () => {
  const before = await service.membershipBookingSummary();
  const refunded = booking();
  const unpaid = booking();
  await Booking.collection.insertMany([refunded, unpaid]);
  await PaymentHistory.collection.insertMany([
    { bookingId: refunded._id, type: "refund", amount: 30 },
    { bookingId: unpaid._id, type: "booking", amount: 0 },
  ]);
  const after = await service.membershipBookingSummary();
  assert.equal(after.count, before.count + 2);
  assert.equal(after.revenue.total, before.revenue.total - 30);
  assert.equal(after.revenue.withoutRecordedPayments, before.revenue.withoutRecordedPayments);
});

test("summary uses one aggregation and the existing bookingId index without exposing rows", async (t) => {
  const original = Booking.aggregate;
  t.mock.method(Booking, "aggregate", function (...args) { return original.apply(this, args); });
  t.mock.method(PaymentHistory, "find", () => { throw new Error("N+1 payment query"); });
  await service.membershipBookingSummary();
  assert.equal(Booking.aggregate.mock.callCount(), 1);
  const plan = await Booking.aggregate(service.membershipBookingSummaryPipeline()).explain("executionStats");
  const lookup = plan.stages.find((stage) => stage.$lookup);
  assert.ok(lookup.indexesUsed.includes("bookingId_1_createdAt_-1"));
  t.diagnostic(`Payment lookup indexes: ${lookup.indexesUsed.join(", ")}; foreign scans: ${lookup.collectionScans}`);
  assert.equal(lookup.collectionScans, 0);
});

test("booking analytics retain the summary authentication and permission checks", async () => {
  assert.equal((await client(ctx.base)("GET", "/memberships/summary")).status, 401);
  const outsider = await createUserAndLogin(ctx.base, { role: "SALES_EXECUTIVE" });
  assert.equal((await client(ctx.base, outsider.token)("GET", "/memberships/summary")).status, 403);
  assert.equal((await api("GET", "/memberships/summary?status=active")).status, 400);
});

test("summary fields are global, refresh from stored historical bookings, and preserve membership metrics", async () => {
  const before = (await api("GET", "/memberships/summary")).json.data;
  const filtered = await api("GET", "/memberships?plan=pro&q=no-matching-member&page=2&limit=1");
  assert.equal(filtered.status, 200);
  assert.equal(filtered.json.pagination.total, 0);
  const afterFiltering = (await api("GET", "/memberships/summary")).json.data;
  assert.equal(afterFiltering.totalMembershipBookings, before.totalMembershipBookings);
  assert.equal(afterFiltering.totalMembershipBookingRevenue, before.totalMembershipBookingRevenue);

  const historical = booking({ createdAt: new Date("2020-01-01T00:00:00Z") });
  await Booking.collection.insertOne(historical);
  await PaymentHistory.collection.insertOne({ bookingId: historical._id, type: "booking", amount: 150 });
  const refreshed = await api("GET", "/memberships/summary");
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.headers.get("cache-control"), "no-store");
  assert.equal(refreshed.json.data.totalMembershipBookings, before.totalMembershipBookings + 1);
  assert.equal(refreshed.json.data.totalMembershipBookingRevenue, before.totalMembershipBookingRevenue + 150);
  assert.equal(refreshed.json.data.totalMembershipBookings, refreshed.json.data.bookings.count);
  assert.equal(refreshed.json.data.totalMembershipBookingRevenue, refreshed.json.data.bookings.revenue.total);
  // All existing membership metrics remain byte-for-byte equal when only a
  // historical booking/payment is added to the isolated test database.
  for (const key of Object.keys(before).filter((key) => !["generatedAt", "bookings", "totalMembershipBookings", "totalMembershipBookingRevenue"].includes(key))) {
    assert.deepEqual(refreshed.json.data[key], before[key], key);
  }
});
