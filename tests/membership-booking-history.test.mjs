import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

let ctx, api, Booking, Lead, Membership, member, owner, otherOwner, company, lead, foreignLead;
const START = new Date("2026-01-01T00:00:00Z");
const END = new Date("2027-01-01T00:00:00Z");
const APPLIED = new Date("2026-06-01T00:00:00Z");
const NOTE = "Membership-discount bookings matched within this validity period. Exact membership reference was not recorded.";
const id = () => new ctx.mongoose.Types.ObjectId();
const history = (query = "") => api("GET", `/memberships/${member._id}/bookings${query}`);

before(async () => {
  ctx = await startTestApp();
  const account = await createUserAndLogin(ctx.base);
  api = client(ctx.base, account.token);
  Booking = (await import("../src/models/booking.model.js")).default;
  Lead = (await import("../src/models/lead.model.js")).default;
  Membership = (await import("../src/models/membership.model.js")).default;
  company = id(); owner = id(); otherOwner = id();
  member = { _id: id(), customerId: owner, membershipId: "MEM-HISTORY", activatedAt: START, expiresAt: END,
    plan: "plus", payment: { status: "completed", amount: 1999 } };
  await Membership.collection.insertOne(member);
  lead = { _id: id(), customerId: owner, company };
  foreignLead = { _id: id(), customerId: otherOwner, company };
  await Lead.collection.insertMany([lead, foreignLead]);
});
after(async () => { await ctx?.stop(); });

function record(code, extra = {}) {
  return { _id: id(), bookingCode: code, lead: lead._id, company, createdBy: company,
    bookingSource: "dashboard", isDeleted: false, status: "completed", createdAt: APPLIED,
    fromDate: new Date("2028-01-01"), toDate: new Date("2028-01-03"), serviceType: "pickup_drop",
    customerName: "Same name", mobileNumber: "9000000000", aadhaarNumber: "PRIVATE_IDENTITY",
    payment: { totalAmount: 1000, membershipDiscount: 100, bookingAmountPaid: 200, paymentId: "PRIVATE_PAYMENT" },
    ...extra };
}

test("a successfully queried empty booking collection is distinguished from unavailable history", async () => {
  const response = await history();
  assert.equal(response.status, 200);
  assert.equal(response.json.data.bookingsPagination.total, 0);
  assert.deepEqual(response.json.data.bookingsSummary, {
    totalBookings: 0, membershipDiscount: 0,
    revenue: { total: 0, gross: 0, refunds: 0, basis: "recorded_payments_less_refunds", withoutRecordedPayments: 0 },
  });
});

test("unmatched history remains unavailable instead of claiming an empty purchase history", async () => {
  await Booking.collection.insertMany([
    record("PHONE-ONLY", { lead: id() }),
    record("OTHER-CUSTOMER", { lead: foreignLead._id }),
    record("MANUAL-DISCOUNT", { payment: { membershipDiscount: 0, discountAmount: 500 } }),
    record("BEFORE", { createdAt: new Date(START.getTime() - 1), fromDate: APPLIED, paymentDate: APPLIED }),
    record("AT-EXPIRY", { createdAt: END }),
    record("UPDATED-IN-TERM", { createdAt: new Date(START.getTime() - 1), updatedAt: APPLIED }),
    record("MISSING-TIMESTAMP", { createdAt: null }),
    record("TEXT-TIMESTAMP", { createdAt: APPLIED.toISOString() }),
    record("CHECKOUT", { bookingSource: "customer_app" }),
    record("MIRRORED-CHECKOUT", { membershipDiscount: 100 }),
    record("UNKNOWN-SOURCE", { bookingSource: "operation_app" }),
    record("NO-PROVENANCE", { createdBy: null }),
    record("PENDING", { status: "pending" }),
    record("DELETED", { isDeleted: true }),
    record("STRING-DISCOUNT", { payment: { membershipDiscount: "100" } }),
    record("CONFLICTING-ID", { customerId: otherOwner }),
    record("CROSS-COMPANY", { company: id(), customerId: owner }),
    record("UNVERIFIED-DIRECT-MEMBERSHIP", { membershipId: member._id, lead: foreignLead._id }),
  ]);
  const response = await history();
  assert.equal(response.status, 409);
  assert.equal(response.json.code, "MEMBERSHIP_BOOKINGS_UNAVAILABLE");
  const detail = await api("GET", `/memberships/${member._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.bookingsAssociation.status, "unavailable");
  assert.deepEqual(detail.json.data.bookings, []);
  assert.equal(detail.json.data.bookingsDiscountTotal, null);
  assert.equal(detail.json.data.bookingsPagination, null);
});

test("ID relationships, benefit evidence and creation-time application boundaries work together", async () => {
  await Booking.collection.insertMany([
    record("LEAD-ID"),
    record("AT-ACTIVATION", { createdAt: START }),
    record("BEFORE-EXPIRY", { createdAt: new Date(END.getTime() - 1) }),
    record("LEGACY-CUSTOMER-ID", { lead: undefined, customerId: owner }),
    record("LEGACY-CUSTOMER-REF", { lead: undefined, customer: owner }),
    record("MULTIPLE-AGREEING-LINKS", { customerId: owner, customer: owner }),
    record("CANCELLED-AFTER-BENEFIT", { status: "cancelled" }),
  ]);
  const response = await history();
  assert.equal(response.status, 200);
  const data = response.json.data;
  assert.equal(data.bookingsMembershipId, String(member._id));
  assert.equal(data.bookingsAssociation.status, "inferred");
  assert.equal(data.bookingsAssociation.note, NOTE);
  assert.equal(data.bookingsPagination.total, 7);
  assert.equal(data.bookingsDiscountTotal, 700);
  assert.equal(data.bookingsSummary.revenue.total, null);
  assert.equal(data.bookingsSummary.revenue.withoutRecordedPayments, 7);
  assert.equal(data.bookings.length, 7);
  assert.equal(new Set(data.bookings.map((row) => row.id)).size, 7);
  for (const row of data.bookings) {
    assert.equal(row.matchType, "customer_benefit_validity");
    assert.equal(row.benefitAppliedAt, row.createdAt);
    assert.ok(new Date(row.benefitAppliedAt) >= START && new Date(row.benefitAppliedAt) < END);
    assert.equal(row.amount, 1000);
    assert.equal(row.advancePaid, 200);
  }
  assert.equal(JSON.stringify(data).includes("PRIVATE_"), false);
  assert.equal(JSON.stringify(data).includes("9000000000"), false);
  const detail = (await api("GET", `/memberships/${member._id}`)).json.data;
  assert.deepEqual(detail.bookings, data.bookings);
  assert.equal(detail.bookingsAssociation.note, NOTE);
});

test("pagination is server-side and stable, and dataset totals do not depend on the page", async () => {
  const first = (await history("?page=1&limit=2")).json.data;
  const second = (await history("?page=2&limit=2")).json.data;
  assert.deepEqual(first.bookingsPagination, { page: 1, limit: 2, total: 7, pages: 4 });
  assert.equal(first.bookings.length, 2);
  assert.equal(second.bookings.length, 2);
  assert.equal(new Set([...first.bookings, ...second.bookings].map((row) => row.id)).size, 4);
  assert.equal(second.bookingsDiscountTotal, first.bookingsDiscountTotal);
  assert.equal(first.bookingsLimited, true);
});

test("the current recorded term gates results after renewal without claiming exact renewal attribution", async () => {
  await Membership.collection.updateOne({ _id: member._id }, { $set: { activatedAt: new Date("2026-08-01"), expiresAt: new Date("2027-08-01") } });
  const response = await history();
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.data.bookings.map((row) => row.bookingCode), ["AT-EXPIRY", "BEFORE-EXPIRY"]);
  assert.equal(response.json.data.bookingsAssociation.status, "inferred");
  assert.equal(response.json.data.bookingsAssociation.note, NOTE);
  await Membership.collection.updateOne({ _id: member._id }, { $set: { activatedAt: START, expiresAt: END } });
});

test("missing membership dates/customer references and deleted customers never trigger phone matching", async () => {
  for (const [fields, reason] of [
    [{ customerId: null }, "customer_reference_unavailable"],
    [{ activatedAt: null }, "membership_validity_unavailable"],
    [{ expiresAt: START }, "membership_validity_unavailable"],
  ]) {
    await Membership.collection.updateOne({ _id: member._id }, { $set: fields });
    const response = await history();
    assert.equal(response.status, 409);
    assert.equal(response.json.details.reason, reason);
    await Membership.collection.updateOne({ _id: member._id }, { $set: { customerId: owner, activatedAt: START, expiresAt: END } });
  }
  // No Customer document was inserted: a stored ID relationship survives a
  // deleted profile without a new identity guess from a phone/name.
  assert.equal((await history()).json.data.bookingsPagination.total, 7);
});

test("history reuses authentication/permissions and validates every pagination parameter", async () => {
  assert.equal((await client(ctx.base)("GET", `/memberships/${member._id}/bookings`)).status, 401);
  const outsider = await createUserAndLogin(ctx.base, { role: "SALES_EXECUTIVE" });
  assert.equal((await client(ctx.base, outsider.token)("GET", `/memberships/${member._id}/bookings`)).status, 403);
  for (const query of ["?page=0", "?limit=101", "?page=1&page=2", "?customerId=bad", "?membershipId=anything"]) {
    assert.equal((await history(query)).status, 400, query);
  }
  assert.equal((await api("GET", "/memberships/invalid/bookings")).status, 400);
  assert.equal((await api("GET", `/memberships/${id()}/bookings`)).status, 404);
});

test("history reads use one aggregation with indexed Lead lookups and preserve stored bookings", async (t) => {
  const { membershipBookingHistory, membershipBookingHistoryPipeline } = await import("../src/services/membershipBookingHistory.js");
  const stored = await Booking.collection.find({}).toArray();
  const aggregate = Booking.aggregate;
  t.mock.method(Booking, "aggregate", function (pipeline) {
    assert.doesNotMatch(JSON.stringify(pipeline), /mobileNumber|customerName|email/);
    return aggregate.call(this, pipeline);
  });
  await membershipBookingHistory(member, { page: 1, limit: 2 });
  assert.equal(Booking.aggregate.mock.callCount(), 1);
  const plan = await Booking.aggregate(membershipBookingHistoryPipeline(member)).explain("executionStats");
  const lookup = plan.stages.find((stage) => stage.$lookup);
  assert.ok(lookup.indexesUsed.includes("_id_"));
  assert.equal(lookup.collectionScans, 0);
  assert.deepEqual(await Booking.collection.find({}).toArray(), stored);
});

test("history projects actual vehicle/payment/bill snapshots and aggregates only its matched ledger records", async () => {
  const PaymentHistory = (await import("../src/models/paymentHistory.model.js")).default;
  const Handover = (await import("../src/models/handover.model.js")).default;
  const booking = await Booking.findOne({ bookingCode: "LEAD-ID" }).lean();
  const cancelled = await Booking.findOne({ bookingCode: "CANCELLED-AFTER-BENEFIT" }).lean();
  const outside = await Booking.findOne({ bookingCode: "BEFORE" }).lean();
  const handover = { _id: id(), bookingId: booking._id, payment: { billSummary: { totalAmount: 900 }, paymentStatus: "partial" } };
  await Handover.collection.insertOne(handover);
  await Booking.collection.updateOne({ _id: booking._id }, { $set: {
    handover: handover._id, vehicleName: "Baleno", vehicleNumber: "AS-01-1234", "payment.paymentStatus": "pending",
    "payment.discountAmount": 100, "payment.billSummary.totalAmount": 950,
  } });
  await Booking.collection.updateOne({ bookingCode: "LEGACY-CUSTOMER-ID" }, { $set: { "payment.billSummary.totalAmount": 0, "payment.paymentStatus": "paid" } });
  await PaymentHistory.collection.insertMany([
    { bookingId: booking._id, type: "booking", amount: 1000, paymentBreakdown: { cash: 1000 } },
    { bookingId: String(booking._id), type: "rental", amount: 0, paymentBreakdown: { cash: 200 } },
    { bookingId: booking._id, type: "refund", amount: 100 },
    { bookingId: cancelled._id, type: "booking", amount: 80 },
    { bookingId: cancelled._id, type: "refund", amount: 30 },
    { bookingId: outside._id, type: "booking", amount: 900000 },
    { bookingId: booking._id, type: "membership", amount: 1999 },
  ]);
  const data = (await history()).json.data;
  const row = data.bookings.find((item) => item.id === String(booking._id));
  assert.deepEqual(row.vehicle, { name: "Baleno", number: "AS-01-1234" });
  assert.equal(row.amount, 1000);
  assert.equal(row.membershipDiscount, 100);
  assert.equal(row.finalAmount, 900, "saved net bill is not discounted twice");
  assert.equal(row.finalAmountBasis, "handover_bill");
  assert.equal(row.paymentStatus, "partial");
  assert.equal(data.bookings.find((item) => item.bookingCode === "LEGACY-CUSTOMER-ID").finalAmount, 0);
  assert.equal(data.bookings.find((item) => item.bookingCode === "AT-ACTIVATION").finalAmount, null);
  assert.equal(data.bookingsSummary.totalBookings, 7);
  assert.equal(data.bookingsSummary.membershipDiscount, 700);
  assert.deepEqual(data.bookingsSummary.revenue, {
    total: 1150, gross: 1280, refunds: 130, basis: "recorded_payments_less_refunds", withoutRecordedPayments: 5,
  });
  const secondPage = (await history("?page=2&limit=2")).json.data;
  assert.deepEqual(secondPage.bookingsSummary, data.bookingsSummary);
  // A mismatched handover reference cannot leak a different bill/status.
  await Handover.collection.updateOne({ _id: handover._id }, { $set: { bookingId: id() } });
  const changed = (await history()).json.data.bookings.find((item) => item.id === row.id);
  assert.equal(changed.finalAmount, 950);
  assert.equal(changed.finalAmountBasis, "booking_bill");
  assert.equal(changed.paymentStatus, "pending");
});

test("known customer bookings with no membership usage return a reliable empty history", async () => {
  const customerId = id(), memberId = id(), bookingId = id();
  await Membership.collection.insertOne({ ...member, _id: memberId, customerId, membershipId: "MEM-EMPTY" });
  await Booking.collection.insertOne(record("ORDINARY", { _id: bookingId, lead: null, customerId, payment: { membershipDiscount: 0, discountAmount: 200 } }));
  const response = await api("GET", `/memberships/${memberId}/bookings`);
  assert.equal(response.status, 200);
  assert.equal(response.json.data.bookingsPagination.total, 0);
  assert.equal(response.json.data.bookingsSummary.revenue.total, 0);
  await Booking.collection.updateOne({ _id: bookingId }, { $set: { "payment.membershipDiscount": 50, bookingSource: "customer_app" } });
  assert.equal((await api("GET", `/memberships/${memberId}/bookings`)).status, 409, "unknown application timing must not turn into empty history");
});

test("database read failures remain server errors rather than empty history or zero totals", async (t) => {
  t.mock.method(Booking, "aggregate", async () => { throw new Error("Isolated history read failure"); });
  const response = await history();
  assert.equal(response.status, 500);
  assert.equal(response.json.success, false);
  assert.equal(response.json.data, undefined);
  assert.notEqual(response.json.code, "MEMBERSHIP_BOOKINGS_UNAVAILABLE");
});

test("historical confirmation IDs and recorded discount changes recover Operation App history without guessing dates", async () => {
  const Activity = (await import("../src/models/customerActivity.model.js")).default;
  const Audit = (await import("../src/models/apiActivityLog.model.js")).default;
  const customerId = id(), membershipId = id(), bookingId = id();
  await Membership.collection.insertOne({ ...member, _id: membershipId, customerId, membershipId: "MEM-AUDITED" });
  const booking = record("AUDITED-OPERATION", {
    _id: bookingId, lead: null, bookingSource: "operation_app", membershipDiscount: 100,
    createdAt: new Date(START.getTime() - 1000),
  });
  await Booking.collection.insertOne(booking);
  const confirmation = { customerId, action: "sent_confirm_notif", details: { bookingId: String(bookingId) }, createdAt: new Date(END.getTime() + 1000) };
  await Activity.collection.insertMany([confirmation, { ...confirmation, details: { bookingId } }]);
  const read = () => api("GET", `/memberships/${membershipId}/bookings`);
  assert.equal((await read()).status, 409, "a notification is identity evidence, never a benefit timestamp");
  const audit = {
    _id: id(), entityId: String(bookingId), entityType: "booking", method: "PUT", statusCode: 200, outcome: "success", createdAt: APPLIED,
    changes: [{ entityType: "booking", entityId: String(bookingId), field: "Payment Membership Discount", oldValue: 50, newValue: 100 }],
  };
  await Audit.collection.insertOne(audit);
  const data = (await read()).json.data;
  assert.equal(data.bookingsPagination.total, 1);
  assert.equal(data.bookingsDiscountTotal, 100);
  assert.equal(data.bookings[0].benefitAppliedAt, APPLIED.toISOString());
  assert.equal(data.bookings[0].createdAt, booking.createdAt.toISOString());
  assert.equal(data.bookingsAssociation.status, "inferred");
  assert.equal(data.bookingsAssociation.note, NOTE);
  assert.equal(data.bookingsSummary.revenue.total, null);
  // Neither a conflicting customer reference nor notification audience is
  // silently overridden by an otherwise valid discount audit.
  await Booking.collection.updateOne({ _id: bookingId }, { $set: { customerId: otherOwner } });
  assert.equal((await read()).status, 409);
  await Booking.collection.updateOne({ _id: bookingId }, { $unset: { customerId: "" } });
  const conflictingEvent = { ...confirmation, _id: id(), customerId: otherOwner };
  await Activity.collection.insertOne(conflictingEvent);
  assert.equal((await read()).status, 409);
  await Activity.collection.deleteOne({ _id: conflictingEvent._id });
  // The latest change takes precedence: never use an earlier in-period audit
  // to attribute the current value after an out-of-period change.
  await Audit.collection.insertOne({ ...audit, _id: id(), createdAt: END });
  assert.equal((await read()).status, 409);
});

test("historical benefit evidence rejects failed, unrelated, stale, unchanged and malformed audits", async () => {
  const Activity = (await import("../src/models/customerActivity.model.js")).default;
  const Audit = (await import("../src/models/apiActivityLog.model.js")).default;
  const customerId = id(), membershipId = id();
  await Membership.collection.insertOne({ ...member, _id: membershipId, customerId, membershipId: "MEM-AUDIT-REJECT" });
  const cases = [
    { outcome: "failed" }, { statusCode: 500 }, { method: "GET" },
    { createdAt: END }, { createdAt: new Date(START.getTime() - 1) }, { createdAt: APPLIED.toISOString() },
    { changes: [{ entityType: "lead", field: "Payment Membership Discount", oldValue: 0, newValue: 100 }] },
    { changes: [{ entityType: "booking", field: "Payment Membership Discount", oldValue: 100, newValue: 100 }] },
    { changes: [{ entityType: "booking", field: "Payment Membership Discount", oldValue: 0, newValue: 90 }] },
    { changes: [{ entityType: "booking", field: "Payment Membership Discount", oldValue: 0, newValue: "100" }] },
    { changes: [{ entityType: "booking", field: "Payment Discount Amount", oldValue: 0, newValue: 100 }] },
    { mismatchedEntity: true }, { noConfirmation: true }, { discount: 0 }, { status: "pending" }, { isDeleted: true },
    { createdAt: new Date(APPLIED.getTime() - 1000) },
  ];
  for (const [index, scenario] of cases.entries()) {
    const bookingId = id();
    await Booking.collection.insertOne(record(`BAD-AUDIT-${index}`, {
      _id: bookingId, lead: null, bookingSource: "operation_app", membershipDiscount: 100,
      payment: { membershipDiscount: scenario.discount ?? 100 }, status: scenario.status || "completed", isDeleted: scenario.isDeleted || false,
    }));
    if (!scenario.noConfirmation) await Activity.collection.insertOne({
      customerId, action: "sent_confirm_notif", details: { bookingId }, createdAt: APPLIED,
    });
    const changes = scenario.changes || [{ entityType: "booking", field: "Payment Membership Discount", oldValue: 0, newValue: 100 }];
    const audit = { entityType: "booking", entityId: String(bookingId), method: "PUT", statusCode: 200, outcome: "success",
      createdAt: APPLIED, ...scenario, changes: changes.map((change) => ({ ...change, entityId: scenario.mismatchedEntity ? String(id()) : String(bookingId) })) };
    await Audit.collection.insertOne(audit);
  }
  const response = await api("GET", `/memberships/${membershipId}/bookings`);
  assert.equal(response.status, 409);
  assert.equal(response.json.code, "MEMBERSHIP_BOOKINGS_UNAVAILABLE");
});
