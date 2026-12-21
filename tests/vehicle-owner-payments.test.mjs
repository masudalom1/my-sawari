import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin, jpegBlob } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { normalizeOwnerPayment } from "../src/utils/vehicleOwnerPayment.js";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

const body = patch => ({ vehicleId: "0123456789abcdef01234567", version: 0, clientRequestId: randomUUID(), amount: "100.01",
  paymentDate: "2026-01-01", method: "cash", transactionReference: "", remarks: "", ...patch });
test("payment inputs use exact paise, real business dates and explicit overpayment confirmation", () => {
  assert.equal(normalizeOwnerPayment(body()).amountPaise, 10001);
  for (const method of ["cash", "upi", "bank_transfer", "cheque", "other"]) assert.equal(normalizeOwnerPayment(body({ method })).method, method);
  for (const patch of [{ amount: 0 }, { amount: -1 }, { amount: "0.001" }, { amount: "1e2" }, { amount: null }, { amount: "10000000000001" },
    { version: false }, { version: 0.1 }, { paymentDate: "2026-02-30" }, { paymentDate: "9999-01-01" }, { method: "razorpay" },
    { confirmOverpayment: "yes" }, { actualAmountPaid: 999 }, { transactionReference: {} }, { remarks: "x".repeat(501) }]) {
    assert.throws(() => normalizeOwnerPayment(body(patch)));
  }
  assert.equal(normalizeOwnerPayment(body({ confirmOverpayment: "true" })).confirmOverpayment, true);
});

test("owner rent payments reuse the monthly ledger with atomic history, receipts and derived settlement totals", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db);
  await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token), today = currentIndiaDate(), [year, month] = today.split("-").map(Number);
  const reader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER" });
  await RolePermission.create({ businessName: "Test Rentals", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const readerApi = client(ctx.base, reader.token);
  const outsider = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Other Rentals" });
  await RolePermission.create({ businessName: "Other Rentals", role: "OPERATIONS", permissions: { "page.vehicleOwners.view": true, "page.vehicleOwners.edit": true }, updatedBy: actor.user.id });
  let sequence = 0;
  const fixture = async (patch = {}) => {
    const vehicle = await Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Payment Car", vehicleNumber: `AS01PY${String(++sequence).padStart(4, "0")}`,
      manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5,
      pricePerDay: 999, createdAt: new Date(`${today.slice(0, 7)}-01T00:00:00+05:30`) });
    const response = await api("POST", "/vehicle-owners", { vehicleId: String(vehicle._id), year, month, rate: 1000, carRent: 1000,
      ownerName: "Payment Owner", ownerContactNumber: "9876543210", ...patch });
    assert.equal(response.status, 201, JSON.stringify(response.json)); return { owner: response.json.data, vehicle };
  };
  const request = async (owner, patch = {}) => {
    const saved = await Owner.findById(owner._id);
    return body({ vehicleId: String(saved.vehicleId), version: saved.__v, paymentDate: today, ...patch });
  };
  const multipart = (data, receipt = false) => {
    const form = new FormData(); for (const [key, value] of Object.entries(data)) form.append(key, String(value));
    if (receipt) form.append("receipt", jpegBlob(), "payment.jpg"); return form;
  };
  const { owner, vehicle } = await fixture({ actualAmountPaid: 100 }), path = `/vehicle-owners/${owner._id}/payments`;
  let firstPayment;
  await t.test("existing owner permissions and server validation protect payment writes before uploads", async () => {
    const uploads = ctx.cloudinary.uploads, data = await request(owner);
    assert.equal((await readerApi("POST", path, multipart(data, true))).status, 403); assert.equal(ctx.cloudinary.uploads, uploads);
    assert.equal((await client(ctx.base)("POST", path, data)).status, 401);
    assert.equal((await client(ctx.base, outsider.token)("POST", path, data)).status, 404);
    for (const patch of [{ amount: 0 }, { amount: "1.001" }, { paymentDate: "9999-01-01" }, { method: "invalid" }, { actualAmountPaid: 999 }]) {
      assert.equal((await api("POST", path, { ...data, ...patch })).status, 400);
    }
    assert.equal((await Owner.findById(owner._id)).actualAmountPaid, 100);
  });
  await t.test("partial payments retain opening paid amounts and refresh history, table and summaries", async () => {
    const data = await request(owner, { amount: 200, method: "upi", transactionReference: "UPI-RENT-001", remarks: "First partial rent payment" });
    const response = await api("POST", path, multipart(data, true)); assert.equal(response.status, 201, JSON.stringify(response.json));
    firstPayment = response.json.data.payment;
    assert.equal(response.json.data.settlement.actualAmountPaid, 300); assert.equal(response.json.data.settlement.balance, 700);
    assert.equal(response.json.data.settlement.paymentStatus, "PARTIALLY_PAID"); assert.equal(firstPayment.amount, 200);
    assert.equal(firstPayment.ownerName, owner.ownerName); assert.equal(firstPayment.vehicleId, String(vehicle._id));
    assert.match(firstPayment.receipt.url, /\/payments\/.*\/receipt$/); assert.doesNotMatch(JSON.stringify(response.json), /res\.cloudinary|publicId|accountNumberEnc/);
    assert.doesNotMatch(JSON.stringify(await Owner.findById(owner._id)), /res\.cloudinary|publicId|clientRequestId/);
    const history = await readerApi("GET", `/vehicle-owners/${owner._id}/financial-history`);
    assert.equal(history.json.data.openingPaidAmount, 100); assert.equal(history.json.data.payments.length, 1);
    assert.equal(history.json.data.rentBreakdown.totalPaid, 300); assert.equal(history.json.data.rentBreakdown.remainingBalance, 700);
    const list = await api("GET", `/vehicle-owners?vehicleId=${vehicle._id}&year=${year}&month=${month}`);
    assert.equal(list.json.data[0].actualAmountPaid, 300); assert.equal(list.json.data[0].balance, 700);
    assert.equal(list.json.data[0].ownerPaymentHistory, undefined);
    const summary = await api("GET", `/vehicle-owners/summary?vehicleId=${vehicle._id}&year=${year}&month=${month}`);
    assert.equal(summary.json.data.totalActualAmountPaid, 300); assert.equal(summary.json.data.totalBalance, 700);
    const before = await Owner.findById(owner._id).lean(), destroyed = ctx.cloudinary.destroyed.length;
    const retry = await api("POST", path, multipart(data, true)); assert.equal(retry.status, 200); assert.equal(retry.json.duplicate, true);
    assert.equal(ctx.cloudinary.destroyed.length, destroyed + 1); assert.deepEqual(await Owner.findById(owner._id).lean(), before);
    assert.equal((await api("POST", path, multipart({ ...data, amount: 201 }, true))).status, 409);
  });
  await t.test("concurrent retries create one entry; new requests cannot reuse a reference or stale totals", async () => {
    const data = await request(owner, { amount: 50, method: "bank_transfer", transactionReference: "BANK-RENT-002" });
    const responses = await Promise.all([api("POST", path, data), api("POST", path, data)]);
    assert.deepEqual(responses.map(row => row.status).sort(), [200, 201]);
    let saved = await Owner.findById(owner._id); assert.equal(saved.actualAmountPaid, 350); assert.equal(saved.ownerPaymentHistory.length, 2);
    assert.equal((await api("POST", path, await request(owner, { method: "bank_transfer", transactionReference: "bank-rent-002" }))).status, 409);
    const stale = await request(owner, { amount: 25 });
    assert.equal((await api("POST", path, stale)).status, 201);
    assert.equal((await api("POST", path, { ...stale, clientRequestId: randomUUID() })).status, 409);
    saved = await Owner.findById(owner._id); assert.equal(saved.actualAmountPaid, 375); assert.equal(saved.ownerPaymentHistory.length, 3);
  });
  await t.test("overpayments require explicit confirmation and remain on their original settlement", async () => {
    const data = await request(owner, { amount: 700 }), before = await Owner.findById(owner._id).lean();
    const rejected = await api("POST", path, multipart(data, true)); assert.equal(rejected.status, 409);
    assert.equal(rejected.json.code, "OWNER_RENT_OVERPAYMENT_CONFIRMATION_REQUIRED"); assert.deepEqual(await Owner.findById(owner._id).lean(), before);
    const confirmed = await api("POST", path, { ...data, confirmOverpayment: true }); assert.equal(confirmed.status, 201, JSON.stringify(confirmed.json));
    const row = confirmed.json.data.settlement; assert.equal(row.actualAmountPaid, 1075); assert.equal(row.balance, 0); assert.equal(row.extraPaymentMade, 75); assert.equal(row.paymentStatus, "OVERPAID");
    assert.equal(confirmed.json.data.payment.confirmedOverpayment, true);
  });
  await t.test("existing paid-total editing remains available through an immutable correction entry", async () => {
    const before = await Owner.findById(owner._id).lean();
    const corrected = await api("PATCH", `/vehicle-owners/${owner._id}`, { version: before.__v, actualAmountPaid: 900, remarks: "Correct an older unitemized paid amount" });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.json)); assert.equal(corrected.json.data.paymentStatus, "PARTIALLY_PAID");
    const after = await Owner.findById(owner._id).lean(), entry = after.ownerPaymentHistory.at(-1);
    assert.equal(entry.kind, "TOTAL_CORRECTION"); assert.equal(entry.amountPaise, -17500); assert.equal(entry.totalPaidAfterPaise, 90000);
    assert.deepEqual(after.ownerPaymentHistory.slice(0, -1), before.ownerPaymentHistory);
    assert.equal(after.balance, 100); assert.equal(String(entry.recordedBy), actor.user.id);
    for (const invalid of ["invalid", false, null, "1.001"]) {
      assert.equal((await api("PATCH", `/vehicle-owners/${owner._id}`, { version: after.__v, actualAmountPaid: invalid })).status, 400);
    }
    for (const change of [doc => { doc.ownerPaymentHistory[0].amountPaise = 1; }, doc => { doc.ownerPaymentHistory.pop(); }, doc => { doc.actualAmountPaid = 1; }]) {
      const doc = await Owner.findById(owner._id); change(doc); await assert.rejects(doc.save(), /immutable|audited payment|totals/i);
    }
    const moved = await api("PATCH", `/vehicle-owners/${owner._id}`, { version: after.__v, month: month === 12 ? 1 : month + 1 });
    assert.equal(moved.status, 409); assert.deepEqual(await Owner.findById(owner._id).lean(), after);
  });
  await t.test("payment receipts use authenticated existing storage and remain readable after vehicle deletion", async () => {
    const { default: axios } = await import("axios");
    axios.get = async () => ({ headers: { "content-type": "image/jpeg" }, data: Buffer.from([255, 216, 255, 224]) });
    assert.equal((await readerApi("GET", firstPayment.receipt.url)).status, 200);
    assert.equal((await client(ctx.base, outsider.token)("GET", firstPayment.receipt.url)).status, 404);
    await Vehicle.updateOne({ _id: vehicle._id }, { $set: { isDeleted: true } });
    assert.equal((await readerApi("GET", firstPayment.receipt.url)).status, 200);
    assert.equal((await api("POST", path, await request(owner))).status, 404);
    await Vehicle.updateOne({ _id: vehicle._id }, { $set: { isDeleted: false } });
  });
  await t.test("an approved expense after a partial payment preserves that payment and recalculates the next payment correctly", async () => {
    const target = await fixture({ actualAmountPaid: 100 }), paymentPath = `/vehicle-owners/${target.owner._id}/payments`;
    assert.equal((await api("POST", paymentPath, await request(target.owner, { amount: 200 }))).status, 201);
    const before = await Owner.findById(target.owner._id).lean();
    const cost = await api("POST", `/vehicle-owners/${target.owner._id}/expenses`, { vehicleId: String(target.vehicle._id), ownerVersion: before.__v,
      clientRequestId: randomUUID(), expenseType: "repair", expenseDate: today, amount: 100, borneBy: "owner", paidBy: "company", hasDowntime: false, remarks: "Approved owner repair recovery" });
    assert.equal(cost.status, 201, JSON.stringify(cost.json));
    const applied = await api("POST", `/vehicle-owners/${target.owner._id}/expenses/${cost.json.data._id}/apply`, { settlementId: target.owner._id, version: before.__v });
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    const adjusted = await Owner.findById(target.owner._id).lean();
    assert.equal(adjusted.payable, 900); assert.equal(adjusted.actualAmountPaid, 300); assert.equal(adjusted.balance, 600);
    assert.deepEqual(adjusted.ownerPaymentHistory, before.ownerPaymentHistory);
    const paid = await api("POST", paymentPath, await request(target.owner, { amount: 600 })); assert.equal(paid.status, 201, JSON.stringify(paid.json));
    assert.equal(paid.json.data.settlement.paymentStatus, "PAID"); assert.equal(paid.json.data.settlement.actualAmountPaid, 900); assert.equal(paid.json.data.settlement.balance, 0);
  });
  await t.test("automatic next-month generation never copies payment amounts or payment history", async () => {
    const { saveOwnerRentSchedule, generateMonthlyOwnerRent } = await import("../src/services/vehicleOwnerRent.service.js");
    await Owner.db.transaction(async session => saveOwnerRentSchedule(await Owner.findById(owner._id).session(session), true, actor.user.id, session));
    const nextMonth = month === 12 ? 1 : month + 1, nextYear = month === 12 ? year + 1 : year;
    const next = new Date(`${nextYear}-${String(nextMonth).padStart(2, "0")}-01T00:00:00+05:30`);
    const result = await generateMonthlyOwnerRent({ vehicleId: vehicle._id, now: next }); assert.equal(result.failed, 0); assert.equal(result.created, 1);
    const nextKey = currentIndiaDate(next).split("-").map(Number), generated = await Owner.findOne({ vehicleId: vehicle._id, year: nextKey[0], month: nextKey[1] });
    assert.equal(generated.actualAmountPaid, 0); assert.equal(generated.ownerPaymentHistory, undefined); assert.equal(generated.paymentStatus, "UNPAID");
  });
  await t.test("finalized and historical settlements reject new payments while allowing exact saved retries", async () => {
    const data = await request(owner, { amount: 100 }), savedPayment = await api("POST", path, data); assert.equal(savedPayment.status, 201);
    const doc = await Owner.findById(owner._id); doc.finalizedAt = new Date(); await doc.save();
    const before = await Owner.findById(owner._id).lean();
    assert.equal((await api("POST", path, await request(owner, { amount: 1, confirmOverpayment: true }))).status, 409);
    assert.equal((await api("POST", path, data)).json.duplicate, true); assert.deepEqual(await Owner.findById(owner._id).lean(), before);
    const old = await fixture({ year: year - 1 });
    assert.equal((await api("POST", `/vehicle-owners/${old.owner._id}/payments`, await request(old.owner))).status, 409);
  });
  await t.test("index protection failure rolls back both the paid total and its entry and removes the new receipt", async () => {
    const target = await fixture(), before = await Owner.findById(target.owner._id).lean();
    await Owner.collection.dropIndex("vehicle_owner_vehicle_period_unique");
    try {
      const destroyed = ctx.cloudinary.destroyed.length;
      const response = await api("POST", `/vehicle-owners/${target.owner._id}/payments`, multipart(await request(target.owner), true));
      assert.equal(response.status, 503); assert.deepEqual(await Owner.findById(target.owner._id).lean(), before);
      assert.equal(ctx.cloudinary.destroyed.length, destroyed + 1);
    } finally { await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); }
  });
  await t.test("payment history is paginated without exposing storage references", async () => {
    const target = await fixture();
    for (let index = 0; index < 21; index++) {
      assert.equal((await api("POST", `/vehicle-owners/${target.owner._id}/payments`, await request(target.owner, { amount: "0.01" }))).status, 201);
    }
    const first = (await api("GET", `/vehicle-owners/${target.owner._id}/financial-history?paymentPage=1`)).json.data;
    const second = (await api("GET", `/vehicle-owners/${target.owner._id}/financial-history?paymentPage=2&paymentPeriod=all`)).json.data;
    assert.equal(first.payments.length, 20); assert.equal(first.hasMorePayments, true); assert.equal(second.payments.length, 1); assert.equal(second.hasMorePayments, false);
    assert.equal(new Set([...first.payments, ...second.payments].map(entry => entry._id)).size, 21);
    assert.doesNotMatch(JSON.stringify(first), /publicId|res\.cloudinary|clientRequestId/);
  });
  for (const name of ["paymenthistories", "wallets", "wallettransactions", "employeepayments"]) assert.equal(await ctx.mongoose.connection.db.collection(name).countDocuments(), 0);
});
