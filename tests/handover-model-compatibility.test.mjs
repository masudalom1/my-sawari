import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers/harness.mjs";

let ctx, Handover, PaymentHistory;
before(async () => {
  ctx = await startTestApp();
  ({ default: Handover } = await import("../src/models/handover.model.js"));
  ({ default: PaymentHistory } = await import("../src/models/paymentHistory.model.js"));
}, { timeout: 120000 });
after(async () => ctx?.stop());

const oid = () => new ctx.mongoose.Types.ObjectId();
function fixture() {
  return {
    company: oid(), createdBy: oid(), bookingId: oid(),
    customer: { fullName: "Compatibility fixture", mobileNumber: "9876543210", destination: "Test destination" },
    identity: { aadhaarNumber: "123456789012", drivingLicenseNumber: "TEST12345678" },
    vehicle: { vehicleId: oid(), vehicleName: "Stored vehicle", vehicleNumber: "AS01TEST", handoverKm: 0 },
    trip: { pickupDateTime: new Date("2026-12-01T02:30:00Z"), dropDateTime: new Date("2026-12-03T02:30:00Z"), numberOfDays: 2 },
    payment: { totalFare: 1000, totalAmount: 1000, bookingAmountPaid: 200, amountReceivedNow: 300,
      billSummary: { totalFare: 1000, totalAmount: 1000, bookingAmountPaid: 200, amountReceivedNow: 300 } },
  };
}
function bill(row, overrides = {}) {
  return { billNumber: 1, billType: "extension", previousDropDateTime: row.trip.dropDateTime,
    newDropDateTime: new Date("2026-12-04T02:30:00Z"), previousNumberOfDays: 2, newNumberOfDays: 3,
    extraDays: 1, extensionAmount: 500, totalFareAfterThisBill: 1500, createdBy: row.createdBy, ...overrides };
}
const persist = async row => {
  const doc = await Handover.create(row);
  return Handover.collection.findOne({ _id: doc._id });
};

test("benefit snapshots survive a real save without deducting membership or Sawari Cash twice", async () => {
  const row = fixture();
  Object.assign(row, { membershipDiscount: 50, sawariCashUsed: 30 });
  Object.assign(row.payment, { membershipDiscount: 50, sawariCashUsed: 30, discountAmount: 100, totalAmount: 900 });
  Object.assign(row.payment.billSummary, { membershipDiscount: 50, sawariCashUsed: 30, manualDiscount: 20, discountAmount: 100, totalAmount: 900 });
  const saved = await persist(row);
  for (const snapshot of [saved, saved.payment, saved.payment.billSummary]) {
    assert.equal(snapshot.membershipDiscount, 50); assert.equal(snapshot.sawariCashUsed, 30);
  }
  assert.equal(saved.payment.totalAmount, 900); assert.equal(saved.payment.billSummary.totalAmount, 900);
  assert.equal(saved.payment.discountAmount, 100); assert.equal(saved.payment.balanceAmount, 400);
  assert.equal(saved.payment.billSummary.totalCollected, 500);
});

test("GPay and mixed allocations persist at handover, extension and PaymentHistory levels", async () => {
  const row = fixture(), split = { cash: 50, phonePe: 60, gpay: 70, razorpay: 120 };
  row.payment.paymentMethod = "mixed"; row.payment.paymentBreakdown = split;
  row.extensionBills = [bill(row, { amountCollected: 300, paymentBreakdown: split })];
  const saved = await persist(row);
  assert.deepEqual(saved.payment.paymentBreakdown, split);
  assert.deepEqual(saved.extensionBills[0].paymentBreakdown, split);
  const receipt = await PaymentHistory.create({ company: row.company, bookingId: row.bookingId, handoverId: saved._id,
    createdBy: row.createdBy, type: "extension", amount: 300, paymentMethod: "mixed", paymentBreakdown: split });
  const stored = await PaymentHistory.collection.findOne({ _id: receipt._id });
  assert.equal(stored.paymentMethod, "mixed"); assert.deepEqual(stored.paymentBreakdown, split);
});

test("reductions retain a positive adjustment, negative day delta and recorded refund breakdown", async () => {
  const row = fixture();
  row.payment.refundedAmount = 100; row.payment.refundBreakdown = { cash: 40, phonePe: 60 };
  row.extensionBills = [bill(row, { billType: "reduction", newDropDateTime: new Date("2026-12-02T02:30:00Z"),
    newNumberOfDays: 1, extraDays: -1, extensionAmount: 500, totalFareAfterThisBill: 500, amountRefunded: 100 })];
  const saved = await persist(row), reduction = saved.extensionBills[0];
  assert.equal(reduction.billType, "reduction"); assert.equal(reduction.extraDays, -1);
  assert.equal(reduction.extensionAmount, 500); assert.equal(reduction.totalFareAfterThisBill, 500);
  assert.equal(reduction.amountRefunded, 100); assert.deepEqual(saved.payment.refundBreakdown, { cash: 40, phonePe: 60 });
  assert.equal(saved.payment.billSummary.refundedAmount, 100);
});

test("recorded refunds reduce net collections and reopen the correct outstanding balance", async () => {
  const row = fixture();
  Object.assign(row.payment, { bookingAmountPaid: 400, amountReceivedNow: 700, refundedAmount: 200 });
  const saved = await persist(row);
  assert.equal(saved.payment.balanceAmount, 100); assert.equal(saved.payment.refundDue, 0);
  assert.equal(saved.payment.paymentStatus, "partial"); assert.equal(saved.payment.billSummary.totalCollected, 900);
  assert.equal(saved.payment.billSummary.balanceAmount, 100); assert.equal(saved.payment.billSummary.refundDue, 0);
});

test("overpayments compute refund due without issuing a receipt or accumulating on later saves", async () => {
  const row = fixture();
  Object.assign(row.payment, { bookingAmountPaid: 600, amountReceivedNow: 800, refundedAmount: 100, refundDue: 999 });
  const saved = await persist(row), receiptCount = await PaymentHistory.countDocuments({ handoverId: saved._id });
  assert.equal(saved.payment.balanceAmount, 0); assert.equal(saved.payment.refundDue, 300);
  assert.equal(saved.payment.billSummary.totalCollected, 1300); assert.equal(saved.payment.billSummary.refundDue, 300);
  const doc = await Handover.findById(saved._id); doc.notes = "An ordinary later save"; await doc.save();
  const again = await Handover.collection.findOne({ _id: saved._id });
  assert.equal(again.payment.refundedAmount, 100); assert.equal(again.payment.refundDue, 300);
  assert.equal(again.payment.billSummary.totalCollected, 1300);
  assert.equal(await PaymentHistory.countDocuments({ handoverId: saved._id }), receiptCount);
});

test("a historical summary refund is used only when the payment refund is absent", async () => {
  const row = fixture(); row.payment.billSummary.refundedAmount = 100;
  const historical = await persist(row);
  assert.equal(historical.payment.balanceAmount, 600); assert.equal(historical.payment.billSummary.totalCollected, 400);
  row.payment.refundedAmount = 0;
  const explicitZero = await persist(row);
  assert.equal(explicitZero.payment.refundedAmount, 0); assert.equal(explicitZero.payment.billSummary.refundedAmount, 0);
  assert.equal(explicitZero.payment.balanceAmount, 500); assert.equal(explicitZero.payment.billSummary.totalCollected, 500);
});

test("recorded zero charges, discounts and refunds are not replaced with nonzero snapshots", async () => {
  const row = fixture(); row.membershipDiscount = 50; row.sawariCashUsed = 30;
  Object.assign(row.payment, { totalAmount: 0, membershipDiscount: 0, sawariCashUsed: 0, refundedAmount: 0, amountReceivedNow: 0, bookingAmountPaid: 0 });
  Object.assign(row.payment.billSummary, { totalFare: 0, totalAmount: 0, membershipDiscount: 0, sawariCashUsed: 0, refundedAmount: 0 });
  row.payment.paymentBreakdown = { cash: 0, phonePe: 0, gpay: 0, razorpay: 0 };
  const saved = await persist(row);
  assert.equal(saved.payment.totalAmount, 0); assert.equal(saved.payment.billSummary.totalFare, 0);
  assert.equal(saved.payment.membershipDiscount, 0); assert.equal(saved.payment.sawariCashUsed, 0);
  assert.equal(saved.payment.billSummary.membershipDiscount, 0); assert.equal(saved.payment.billSummary.sawariCashUsed, 0);
  assert.equal(saved.payment.paymentBreakdown.gpay, 0); assert.equal(saved.payment.billSummary.totalCollected, 0);
  assert.equal(saved.payment.refundDue, 0); assert.equal(saved.payment.paymentStatus, "paid");
});

test("legacy reads neither invent new snapshots nor write or relabel historical extension bills", async () => {
  const legacy = { _id: oid(), ...fixture() }; legacy.extensionBills = [bill(legacy)]; delete legacy.extensionBills[0].billType;
  await Handover.collection.insertOne(legacy);
  const doc = await Handover.findById(legacy._id);
  for (const path of ["membershipDiscount", "sawariCashUsed", "payment.membershipDiscount", "payment.sawariCashUsed", "payment.refundedAmount", "payment.refundDue", "payment.refundBreakdown.cash", "payment.refundBreakdown.phonePe", "extensionBills.0.amountRefunded", "extensionBills.0.paymentBreakdown.gpay", "extensionBills.0.billType"]) assert.equal(doc.get(path), undefined, path);
  assert.deepEqual(await Handover.collection.findOne({ _id: legacy._id }), legacy);
});

test("nonnegative monetary validation remains in place while reductions allow negative extraDays", () => {
  const row = fixture(); row.extensionBills = [bill(row, { billType: "reduction", extraDays: -1 })];
  assert.equal(new Handover(row).validateSync(), undefined);
  for (const path of ["membershipDiscount", "sawariCashUsed", "payment.membershipDiscount", "payment.sawariCashUsed", "payment.refundedAmount", "payment.refundDue", "payment.refundBreakdown.cash", "payment.refundBreakdown.phonePe", "payment.paymentBreakdown.gpay", "payment.billSummary.refundedAmount", "payment.billSummary.refundDue", "extensionBills.0.amountRefunded", "extensionBills.0.paymentBreakdown.gpay", "extensionBills.0.extensionAmount", "extensionBills.0.totalFareAfterThisBill"]) {
    const doc = new Handover(row); doc.set(path, -1); assert.ok(doc.validateSync()?.errors[path], path);
  }
  const invalidType = new Handover(row); invalidType.extensionBills[0].billType = "refund";
  assert.ok(invalidType.validateSync()?.errors["extensionBills.0.billType"]);
});

test("ordinary no-refund saves preserve paid, partial and pending behavior and the recorded bill", async () => {
  for (const [amountReceivedNow, expected] of [[0, "pending"], [250, "partial"], [1000, "paid"]]) {
    const row = fixture(); Object.assign(row.payment, { bookingAmountPaid: 0, amountReceivedNow });
    const saved = await persist(row);
    assert.equal(saved.payment.paymentStatus, expected); assert.equal(saved.payment.balanceAmount, 1000 - amountReceivedNow);
    assert.equal(saved.payment.totalAmount, 1000); assert.equal(saved.payment.billSummary.totalAmount, 1000);
    assert.equal(saved.payment.billSummary.totalCollected, amountReceivedNow); assert.equal(saved.payment.refundDue, 0);
  }
});
