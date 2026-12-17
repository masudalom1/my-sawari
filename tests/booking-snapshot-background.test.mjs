import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test("booking payments serve indexed reads during a blocked warmup, then reuse an equivalent packed snapshot", { timeout: 90_000 }, async t => {
  const ctx = await startTestApp({ REDIS_ENABLED: "false", DASHBOARD_CACHE: "on" });
  const live = await import("../src/realtime/changeFeed.js");
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: Payment } = await import("../src/models/paymentHistory.model.js");
  const { warmBookingPaymentsLedger } = await import("../src/controllers/dashboard.controller.js");
  const original = Payment.collection.aggregate, gate = deferred(), entered = deferred();
  t.after(async () => { gate.resolve(); Payment.collection.aggregate = original; await live.stopRealtime(); await ctx.stop(); });
  const { token, user } = await createUserAndLogin(ctx.base), api = client(ctx.base, token);
  const owner = new ctx.mongoose.Types.ObjectId(user.id), other = new ctx.mongoose.Types.ObjectId();
  const bid = new ctx.mongoose.Types.ObjectId(), otherBid = new ctx.mongoose.Types.ObjectId();
  await Booking.collection.insertMany([[bid, owner], [otherBid, other]].map(([_id, company]) => ({ _id, company,
    totalDays: 2, fromDate: new Date("2026-11-01"), toDate: new Date("2026-11-03"),
    payment: { vehicleRent: 1000, totalAmount: 1000 }, status: "confirmed", isDeleted: false })));
  await Payment.collection.insertMany([[bid, owner], [otherBid, other]].map(([bookingId, company]) => ({
    bookingId, company, createdBy: owner, type: "booking", amount: 200, paymentMethod: "cash", paymentBreakdown: { cash: 200 },
    createdAt: new Date("2026-11-01T01:00:00Z"), booking: { bookingAmount: 1000, fromDate: new Date("2026-11-01") },
    customer: { fullName: "Snapshot fixture", mobileNumber: "9000000001" }, vehicle: { vehicleName: "Fixture", vehicleNumber: "TEST001" },
  })));
  const baseline = await api("GET", `/dashboard/payments/booking?company=${owner}&limit=1`);
  assert.equal(baseline.status, 200); assert.equal(baseline.json.pagination.total, 1);
  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true); await wait(300);
  let reads = 0;
  Payment.collection.aggregate = function (pipeline, ...args) {
    if (pipeline.some(stage => stage.$project?.v) && Object.keys(pipeline[0].$match || {}).length === 0 && ++reads === 1) {
      entered.resolve(); return gate.promise.then(() => original.call(this, pipeline, ...args));
    }
    return original.call(this, pipeline, ...args);
  };
  const warming = warmBookingPaymentsLedger();
  let timer;
  try {
    await Promise.race([entered.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Packed build not observed")), 10_000); })]);
    clearTimeout(timer);
    const foreground = await Promise.race([api("GET", `/dashboard/payments/booking?company=${owner}&limit=1`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Foreground request waited for blocked snapshot")), 5000); })]);
    clearTimeout(timer);
    assert.equal(foreground.status, 200); assert.equal(foreground.json.summary.ledger.totalPaid, baseline.json.summary.ledger.totalPaid);
    assert.equal(reads, 1, "foreground must not start another full build");
    gate.resolve(); assert.ok(await warming);
    // Another page size avoids an outer HTTP entry populated by the fallback.
    const packed = await api("GET", `/dashboard/payments/booking?company=${owner}&limit=2`);
    assert.equal(packed.status, 200); assert.equal(packed.json.pagination.total, 1);
    for (const field of ["totalBill", "totalReceived", "totalPaid", "currentDue", "refundDue", "amount", "bookingId"])
      assert.deepEqual(packed.json.rows[0][field], baseline.json.rows[0][field], field);
    assert.equal(packed.json.summary.totalAmount, baseline.json.summary.totalAmount);
    assert.equal(reads, 1);
  } finally { clearTimeout(timer); gate.resolve(); await warming; }
});
