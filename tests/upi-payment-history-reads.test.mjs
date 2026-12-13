import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("UPI defaults include historical payment histories of every receipt type and status, with scoped pagination", async t => {
  const ctx = await startTestApp({ PAYMENTS_SCOPE_BY_COMPANY: "true" });
  t.after(() => ctx.stop());
  const { token, user } = await createUserAndLogin(ctx.base), api = client(ctx.base, token);
  const [{ default: Payment }, { default: Booking }] = await Promise.all([
    import("../src/models/paymentHistory.model.js"), import("../src/models/booking.model.js"),
  ]);
  const oid = () => new ctx.mongoose.Types.ObjectId(), owner = new ctx.mongoose.Types.ObjectId(user.id);
  const ownedBooking = oid(), foreignBooking = oid(), unavailableEmployee = oid();
  await Booking.collection.insertMany([
    { _id: ownedBooking, company: owner }, { _id: foreignBooking, company: oid() },
  ]);
  assert.equal(Payment.collection.collectionName, "paymenthistories");
  const types = ["booking", "handover", "rental", "extension", "additional_charge", "receive"];
  const docs = Array.from({ length: 36 }, (_, index) => {
    const method = ["phonepe", "gpay", "razorpay", "mixed"][index % 4];
    const channel = method === "mixed" ? "gpay" : method;
    const createdAt = new Date(Date.UTC(2020 + index % 5, index % 12, 10, 6, index));
    const row = {
      _id: oid(), company: index % 3 === 0 ? null : owner, bookingId: ownedBooking,
      amount: method === "mixed" ? 150 : 100, paymentMethod: method,
      paymentBreakdown: { cash: method === "mixed" ? 50 : 0, phonePe: channel === "phonepe" ? 100 : 0,
        gpay: channel === "gpay" ? 100 : 0, razorpay: channel === "razorpay" ? 100 : 0 },
      type: types[index % types.length],
      customer: { fullName: `History coverage ${index}`, mobileNumber: "9000000001" },
      vehicle: { vehicleName: "History car", vehicleNumber: `HISTORY${index}` },
      createdAt, updatedAt: createdAt, paymentDate: createdAt, customPaymentDate: createdAt, paymentTime: "11:30 am",
      createdBy: index % 2 ? owner : null, transactionId: index % 2 ? `history-${index}` : "",
      upiLast4: [], note: index % 2 ? "Saved receipt note" : "", collectionHistory: [],
    };
    if (index % 2) { row.source = "staff"; row.recordedByName = "Recorded employee"; }
    if (index % 5 === 0) { row.source = "customer_app"; row.createdBy = null; }
    if (index % 3 === 1) {
      row.verificationStatus = "verified";
      if (row.source !== "customer_app") {
        row.isPhonePeCollected = true;
        row.collectedPhonePe = 100;
      }
    }
    if (index % 3 === 2) {
      row.verificationStatus = "partially_verified";
      row.verificationHistory = [{ _id: oid(), channel, amount: 40, verifiedBy: unavailableEmployee,
        verifiedByName: null, verifiedAt: null }];
    }
    return row;
  });
  // Stored allocations remain visible even with an absent/inconsistent label.
  delete docs[30].paymentMethod;
  docs[31].paymentMethod = null;
  docs[32].paymentMethod = "cash";
  docs[33].paymentMethod = "historical label";
  docs[34].paymentBreakdown.razorpay = "100";
  delete docs[35].company;
  delete docs[35].createdAt;
  delete docs[35].updatedAt;
  docs[35].createdBy = unavailableEmployee;
  const denied = [
    { company: oid(), bookingId: ownedBooking },
    { company: null, bookingId: foreignBooking },
    { company: null, bookingId: oid() },
    { bookingId: foreignBooking },
    { company: owner, bookingId: ownedBooking, type: "refund" },
    { company: owner, bookingId: ownedBooking, paymentMethod: "cash", paymentBreakdown: { cash: 100 } },
  ].map(extra => ({ ...docs[0], _id: oid(), ...extra }));
  // Omit company altogether rather than inheriting the first fixture's null.
  delete denied[3].company;
  await Payment.collection.insertMany([...docs, ...denied]);
  const before = await Payment.collection.find().sort({ _id: 1 }).toArray();
  const get = async query => {
    const result = await api("GET", `/dashboard/payments-history/upi?${query}`);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    return result.json;
  };
  const first = await get("section=page");
  const second = await get("section=page&page=2");
  assert.equal(first.total, 36);
  assert.equal(first.data.length, 25);
  assert.equal(second.data.length, 11);
  assert.deepEqual(first.pagination, { page: 1, pageSize: 25, total: 36, totalPages: 2,
    totalRecords: 36, limit: 25, from: 1, to: 25, hasNext: true, hasPrevious: false,
    hasNextPage: true, hasPreviousPage: false });
  const rows = [...first.data, ...second.data];
  assert.deepEqual(new Set(rows.map(row => row._id)), new Set(docs.map(doc => String(doc._id))));
  assert.equal(new Set(rows.map(row => row._id)).size, 36);
  assert.deepEqual(new Set(rows.map(row => row.type)), new Set(types));
  assert.deepEqual(new Set(rows.map(row => row.status)), new Set(["verified", "pending", "partially_verified"]));
  const full = await get("section=all&limit=all"), summary = await get("section=summary");
  assert.deepEqual(rows, full.data);
  assert.equal(summary.total, 36);
  assert.equal(summary.summary.amount, 3600);
  for (const key of ["summary", "stats", "methodTotals"]) assert.deepEqual(summary[key], full[key]);
  for (const doc of docs) {
    const row = rows.find(row => row._id === String(doc._id));
    for (const field of ["_id", "company", "bookingId", "customer", "vehicle", "amount", "paymentMethod",
      "paymentBreakdown", "paymentDate", "paymentTime", "customPaymentDate", "transactionId", "upiLast4", "type",
      "note", "source", "createdBy", "recordedByName", "verificationStatus", "verifiedAmount", "verifiedById",
      "verifiedByLabel", "verifiedAt", "verificationHistory", "createdAt", "updatedAt"])
      assert.ok(Object.hasOwn(row, field), `Missing ${field} on ${doc._id}`);
    assert.equal(row.company, doc.company ? String(doc.company) : null);
    assert.deepEqual(row.paymentBreakdown, doc.paymentBreakdown);
    assert.equal(row.recordedPaymentMethod, doc.paymentMethod ?? null);
    assert.equal(row.createdById, doc.createdBy ? String(doc.createdBy) : null);
    assert.equal(row.source, doc.source ?? null);
    assert.equal(row.verifiedAmount, doc.verificationStatus === "verified" ? 100 : doc.verificationStatus === "partially_verified" ? 40 : 0);
    assert.equal(row.remainingAmount, 100 - row.verifiedAmount);
    assert.equal(row.verifiedAt, null);
    assert.equal(row.verifiedByLabel, null);
  }
  assert.equal(rows.find(row => row._id === String(docs[35]._id)).createdBy, null);
  const filtered = await get("section=page&method=gpay&search=HISTORY35");
  assert.equal(filtered.total, 1);
  assert.equal(filtered.data[0]._id, String(docs[35]._id));
  const datedQuery = "dateType=payment&date=2020-01-10&method=phonepe";
  const dated = await get(`section=page&${datedQuery}`);
  const datedSummary = await get(`section=summary&${datedQuery}`);
  assert.equal(dated.total, 1);
  assert.equal(dated.data[0]._id, String(docs[0]._id));
  assert.equal(datedSummary.total, dated.total);
  assert.deepEqual(await Payment.collection.find().sort({ _id: 1 }).toArray(), before);
});
