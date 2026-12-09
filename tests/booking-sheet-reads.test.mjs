import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("booking ledger starts while the page is pending, with complete totals and unchanged failure boundaries", async t => {
  const ctx = await startTestApp({ DASHBOARD_CACHE: "off" }); t.after(() => ctx.stop());
  const { token, user } = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, token);
  const { default: PaymentHistory } = await import("../src/models/paymentHistory.model.js");
  const { default: Booking } = await import("../src/models/booking.model.js");
  const owner = new ctx.mongoose.Types.ObjectId(user.id), bid = new ctx.mongoose.Types.ObjectId();
  await Booking.collection.insertOne({ _id: bid, company: owner, createdBy: owner, totalDays: 2,
    fromDate: new Date("2026-11-01"), toDate: new Date("2026-11-03"), payment: { vehicleRent: 1000, totalAmount: 1000 }, status: "confirmed", isDeleted: false });
  await PaymentHistory.collection.insertMany(Array.from({ length: 40 }, (_, i) => ({
    _id: new ctx.mongoose.Types.ObjectId(), company: owner, createdBy: owner, bookingId: bid, type: "booking", amount: 10,
    paymentMethod: "cash", paymentBreakdown: { cash: 10 }, createdAt: new Date(1_790_000_000_000 + i), note: `Fixture ${i}`,
    booking: { bookingAmount: 1000 }, customer: { fullName: "Fixture customer", mobileNumber: "9000000001" },
    vehicle: { vehicleName: "Fixture vehicle", vehicleNumber: "TEST001" }, internalMetadata: "unused".repeat(1000), collectionHistory: [],
  })));
  const originalFind = PaymentHistory.find, bookingFind = Booking.find;
  const pageStarted = deferred(), pageGate = deferred(), ledgerStarted = deferred();
  let ledgerObserved = false;
  PaymentHistory.find = function (...args) {
    const query = originalFind.apply(this, args), exec = query.exec;
    query.exec = async function (...execArgs) {
      if (this.options.limit === 1 && this.getFilter().type === "booking") {
        pageStarted.resolve(); await pageGate.promise;
      }
      return exec.apply(this, execArgs);
    };
    return query;
  };
  Booking.find = function (...args) {
    ledgerObserved = true; ledgerStarted.resolve();
    return bookingFind.apply(this, args);
  };
  let response;
  try {
    const reading = api("GET", `/dashboard/payments/booking?limit=1&company=${owner}`);
    await Promise.race([pageStarted.promise, wait(10000)]);
    await Promise.race([ledgerStarted.promise, wait(500)]);
    const overlapped = ledgerObserved;
    pageGate.resolve(); response = await reading;
    assert.equal(overlapped, true, "ledger must not wait for the page query");
  } finally {
    pageGate.resolve(); PaymentHistory.find = originalFind; Booking.find = bookingFind;
  }
  assert.equal(response.status, 200);
  assert.equal(response.json.rows.length, 1);
  assert.equal(response.json.pagination.total, 40);
  assert.equal(response.json.summary.totalAmount, 400);
  assert.equal(response.json.summary.ledgerError, false);
  assert.equal(response.json.rows[0].totalBill, 1000);
  assert.equal(response.json.rows[0].totalReceived, 400);
  const second = await api("GET", `/dashboard/payments/booking?page=2&limit=1&company=${owner}`);
  assert.deepEqual(second.json.summary, response.json.summary);
  assert.notEqual(second.json.rows[0]._id, response.json.rows[0]._id);

  await t.test("distinct-ID failure remains a failed response, not partial ledger success", async () => {
    const original = PaymentHistory.distinct;
    PaymentHistory.distinct = () => ({ exec: async () => { throw new Error("fixture distinct unavailable"); } });
    try { assert.equal((await api("GET", "/dashboard/payments/booking?limit=1")).status, 500); }
    finally { PaymentHistory.distinct = original; }
  });
  await t.test("ledger failure preserves the established explicit partial-result flag", async () => {
    const original = Booking.find;
    Booking.find = () => { throw new Error("fixture ledger unavailable"); };
    try {
      const result = await api("GET", "/dashboard/payments/booking?limit=1");
      assert.equal(result.status, 200); assert.equal(result.json.summary.ledgerError, true);
      assert.equal(result.json.rows.length, 1);
    } finally { Booking.find = original; }
  });
});
