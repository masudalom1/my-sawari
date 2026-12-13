import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { upiPaymentRow } from "../src/services/upiVerification.service.js";
import { collectedOf } from "../src/utils/revenue.utils.js";

const actor = new mongoose.Types.ObjectId();
const at = new Date("2026-12-09T12:00:00Z");
const receipt = (channel = "gpay", amount = 600, extra = {}) => ({
  amount, type: "booking", paymentMethod: channel,
  paymentBreakdown: { cash: 0, phonePe: 0, gpay: 0, razorpay: 0, [channel === "phonepe" ? "phonePe" : channel]: amount },
  ...extra,
});
const verification = (channel, amount, extra = {}) => ({ _id: new mongoose.Types.ObjectId(), channel, amount,
  verifiedBy: actor, verifiedByName: "Actual employee", verifiedAt: at, ...extra });

for (const channel of ["phonepe", "gpay", "razorpay"]) {
  test(`${channel} uncollected flags and text hints stay pending while Operation App collection evidence counts as verified`, () => {
    for (const verificationStatus of [undefined, null, "", "pending", "failed"]) {
      const uncollected = receipt(channel, 600, { verificationStatus,
        isVerified: true, transactionId: channel === "razorpay" ? "1234" : "pay_OnlyAReference",
        note: "Razorpay Verified", collectionHistory: [] });
      const before = JSON.stringify(uncollected), revenue = collectedOf(uncollected, 600);
      const row = upiPaymentRow(uncollected);
      assert.equal(row.verified, false); assert.equal(row.canVerify, true);
      assert.equal(row.verifiedAmount, 0); assert.equal(row.remainingAmount, 600);
      assert.deepEqual(row.reviewReasons, []); assert.equal(row.verifiedBy, null); assert.equal(row.verifiedAt, null);
      assert.deepEqual(row.verification[channel].history, []);
      assert.equal(JSON.stringify(uncollected), before); assert.equal(collectedOf(uncollected, 600), revenue);

      if (verificationStatus !== "failed") {
        const opCollected = receipt(channel, 600, {
          verificationStatus,
          isCollected: true,
          isPhonePeCollected: true,
          collectedAmount: 600,
          collectedPhonePe: 600,
          lastCollectedByName: "Sazzat",
          lastCollectedAt: at,
          collectionHistory: [{ channel, amount: 600, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at }],
        });
        const opRow = upiPaymentRow(opCollected);
        assert.equal(opRow.verified, true);
        assert.equal(opRow.verifiedAmount, 600);
        assert.equal(opRow.remainingAmount, 0);
        assert.equal(opRow.canVerify, false);
        assert.equal(opRow.verifiedBy, "Sazzat");
        assert.equal(opRow.verifiedAt, at);
        assert.equal(opRow.verification[channel].history.length, 1);
      }
    }
  });
  test(`${channel} trusts saved full verification status for Customer App or records with digital collection evidence`, () => {
    const cust = upiPaymentRow(receipt(channel, 600, { source: "customer_app", verificationStatus: "verified" }));
    assert.equal(cust.verified, true); assert.equal(cust.displayStatus, "Verified");
    assert.equal(cust.verifiedAmount, 600); assert.equal(cust.remainingAmount, 0); assert.equal(cust.canVerify, false);

    for (const source of [undefined, null, "operation_app", "website"]) {
      const collected = upiPaymentRow(receipt(channel, 600, {
        source,
        verificationStatus: "verified",
        isPhonePeCollected: true,
        collectedPhonePe: 600,
      }));
      assert.equal(collected.verified, true); assert.equal(collected.displayStatus, "Verified");
      assert.equal(collected.verifiedAmount, 600); assert.equal(collected.remainingAmount, 0); assert.equal(collected.canVerify, false);
      assert.equal(collected.verifiedBy, null); assert.equal(collected.verifiedAt, null);
      assert.deepEqual(collected.verification[channel].history, []);
      assert.equal(collected.verificationSource, undefined); assert.equal(collected.verification[channel].verificationSource, undefined);

      // Uncollected staff/operation_app records poisoned with default verificationStatus: "verified" must stay Pending
      const uncollected = upiPaymentRow(receipt(channel, 600, {
        source,
        verificationStatus: "verified",
        isCollected: false,
        isPhonePeCollected: false,
        collectedAmount: 0,
        collectedPhonePe: 0,
        lastCollectedAt: null,
        lastCollectedBy: null,
        lastCollectedByName: "",
        collectionHistory: [],
      }));
      assert.equal(uncollected.verified, false); assert.equal(uncollected.displayStatus, "Pending");
      assert.equal(uncollected.verifiedAmount, 0); assert.equal(uncollected.remainingAmount, 600); assert.equal(uncollected.canVerify, true);

      const bareUncollected = upiPaymentRow(receipt(channel, 600, { source, verificationStatus: "verified" }));
      assert.equal(bareUncollected.verified, false); assert.equal(bareUncollected.displayStatus, "Pending");
      assert.equal(bareUncollected.verifiedAmount, 0); assert.equal(bareUncollected.remainingAmount, 600); assert.equal(bareUncollected.canVerify, true);
    }
  });
  test(`${channel} explicit stored audit proves verification even when optional metadata is absent`, () => {
    const row = upiPaymentRow(receipt(channel, 600, { verificationHistory: [verification(channel, 500,
      { verifiedBy: null, verifiedByName: null, verifiedAt: null, note: null })] }));
    assert.equal(row.verifiedAmount, 500); assert.equal(row.remainingAmount, 100);
    assert.equal(row.status, "partially_verified"); assert.equal(row.canVerify, true);
    assert.equal(row.verifiedBy, null); assert.equal(row.verifiedAt, null);
    assert.deepEqual(row.reviewReasons, []);
  });
}

test("legacy partial saved audits retain actual employee and date without requiring a name", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { verificationStatus: "partially_verified",
    collectionHistory: [{ channel: "Google Pay", amount: 500, collectedBy: actor, collectedAt: at }] }));
  assert.equal(row.verifiedAmount, 500); assert.equal(row.remainingAmount, 100); assert.equal(row.canVerify, true);
  assert.equal(row.verifiedBy, null); assert.equal(row.verifiedAt, at);
  assert.equal(String(row.verification.gpay.history[0].collectedBy), String(actor));
  assert.deepEqual(row.reviewReasons, []);
});

test("nested verification metadata takes priority over raw collection actor while still counting follow-up Operation App collections", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { collectionHistory: [
    { channel: "gpay", amount: 500, collectedByName: "Collector", verification: { verifiedBy: actor, verifiedByName: "Verifier", verifiedAt: at } },
    { channel: "gpay", amount: 100, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at },
  ] }));
  assert.equal(row.verifiedAmount, 600); assert.equal(row.remainingAmount, 0);
  assert.equal(row.verification.gpay.history[0].verifiedByName, "Verifier");
  assert.equal(row.verification.gpay.history.length, 2);
});

test("canonical verification events are counted once independently of matching collection history", () => {
  const event = verification("gpay", 500);
  const row = upiPaymentRow(receipt("gpay", 600, { verificationHistory: [event],
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: actor, collectedAt: at,
      verification: { verifiedBy: actor, verifiedAt: at } }] }));
  assert.equal(row.verifiedAmount, 500); assert.equal(row.remainingAmount, 100);
  assert.equal(row.verification.gpay.history.length, 1);
});

test("a recorded partial amount takes precedence over a stale full status for every source", () => {
  for (const source of ["customer_app", "operation_app", undefined]) {
    const row = upiPaymentRow(receipt("gpay", 600, { source, verificationStatus: "verified", verificationHistory: [verification("gpay", 500)] }));
    assert.equal(row.verified, false); assert.equal(row.status, "partially_verified");
    assert.equal(row.remainingAmount, 100); assert.equal(row.canVerify, true);
  }
});

test("legacy GPay and Razorpay PhonePe mirrors allocate their actual channel instead of PhonePe", () => {
  for (const channel of ["gpay", "razorpay"]) {
    const row = upiPaymentRow(receipt(channel, 300, { collectedAmount: 300, collectedPhonePe: 300,
      isCollected: true, isPhonePeCollected: true }));
    assert.equal(row.verification.phonepe.amount, 0); assert.equal(row.verification.phonepe.verifiedAmount, 0);
    assert.equal(row.verification[channel].amount, 300); assert.equal(row.verifiedAmount, 300);
    assert.equal(row.verified, true);
    assert.equal(row.canVerify, false); assert.deepEqual(row.reviewReasons, []);
  }
});

test("split verification keeps each actual channel independent and excludes cash", () => {
  const row = upiPaymentRow({ amount: 1000, type: "booking", paymentMethod: "mixed",
    paymentBreakdown: { cash: 100, phonePe: 200, gpay: 300, razorpay: 400 },
    verificationHistory: [verification("phonepe", 200), verification("gpay", 250)] });
  assert.equal(row.upiAmount, 900); assert.equal(row.verifiedAmount, 450); assert.equal(row.remainingAmount, 450);
  assert.equal(row.verification.phonepe.verified, true);
  assert.equal(row.verification.gpay.remainingAmount, 50); assert.equal(row.verification.razorpay.remainingAmount, 400);
});

test("actual full history is verified without requiring an optional saved status", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { verificationHistory: [verification("gpay", 500), verification("gpay", 100)] }));
  assert.equal(row.verified, true); assert.equal(row.remainingAmount, 0); assert.equal(row.verifiedAmount, 600);
  assert.equal(row.verifiedBy, "Actual employee"); assert.equal(row.verifiedAt, at);
});

test("duplicate verification IDs do not count twice, and over-verification is not clamped", () => {
  const event = verification("gpay", 300);
  const duplicate = upiPaymentRow(receipt("gpay", 600, { verificationHistory: [event, event] }));
  assert.equal(duplicate.verifiedAmount, 300); assert.equal(duplicate.canVerify, false);
  const excess = upiPaymentRow(receipt("gpay", 600, { verificationHistory: [verification("gpay", 700)] }));
  assert.equal(excess.verifiedAmount, 700); assert.equal(excess.remainingAmount, -100); assert.equal(excess.verified, false);
});

test("missing money and invalid mixed splits remain financial validation errors, while single-method uses payment amount", () => {
  for (const extra of [{ amount: undefined }, { amount: null }, { amount: 1.001 }, { paymentMethod: "mixed", paymentBreakdown: { cash: 100, gpay: 499 } }]) {
    const row = upiPaymentRow(receipt("gpay", 600, extra));
    assert.equal(row.verified, false); assert.equal(row.canVerify, false); assert.ok(row.reviewReasons.length);
  }
  const anshuman = upiPaymentRow({
    _id: new mongoose.Types.ObjectId(),
    bookingId: new mongoose.Types.ObjectId("6b1b78c8436e962ee045e578"),
    type: "handover",
    source: "operation_app",
    amount: 4770,
    paymentMethod: "phonepe",
    paymentBreakdown: { cash: 0, phonePe: 4720, gpay: 0, razorpay: 0 },
    isCollected: true,
    isPhonePeCollected: true,
    collectedAmount: 4770,
    collectedPhonePe: 4770,
    lastCollectedAt: at,
    lastCollectedBy: actor,
    lastCollectedByName: "Sazzat",
    collectionHistory: [{ _id: new mongoose.Types.ObjectId(), channel: "phonepe", collectedBy: actor, collectedByName: "Sazzat", amount: 4770, collectedAt: at }],
  });
  assert.equal(anshuman.upiAmount, 4770);
  assert.equal(anshuman.verifiedAmount, 4770);
  assert.equal(anshuman.remainingAmount, 0);
  assert.equal(anshuman.verified, true);
  assert.equal(anshuman.displayStatus, "Verified");
  assert.deepEqual(anshuman.reviewReasons, []);
  assert.equal(upiPaymentRow(receipt("gpay", undefined, { amount: undefined })).amount, null);
});

test("invalid optional historical metadata becomes null without inventing display values", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { source: "undefined", transactionId: {}, recordedByName: "",
    createdBy: undefined, createdAt: "invalid", paymentDate: "invalid", customPaymentDate: {}, paymentTime: "",
    upiLast4: [null, {}, "5931"], verificationHistory: [verification("gpay", 500, { verifiedBy: null, verifiedByName: {}, verifiedAt: "invalid" })] }));
  for (const key of ["source", "transactionId", "recordedByName", "createdBy", "createdAt", "paymentDate", "customPaymentDate", "paymentTime", "verifiedBy", "verifiedAt"])
    assert.equal(row[key], null, key);
  assert.deepEqual(row.upiLast4, ["5931"]); assert.equal(row.canVerify, true);
});

test("non-collection hints alone never verify any UPI channel without recorded collection or verified status", () => {
  const hints = [
    { source: "customer_app" }, { isVerified: true },
    { transactionId: "pay_OnlyAReference" }, { note: "Razorpay Verified" },
    { recordedByName: "Customer App" }, { pendingAmount: undefined },
    { source: "operation_app", verificationStatus: "verified" },
  ];
  for (const channel of ["phonepe", "gpay", "razorpay"]) for (const hint of hints) {
    if (channel === "razorpay" && hint.transactionId === "pay_OnlyAReference") continue;
    const payment = receipt(channel, 600, hint), before = JSON.stringify(payment);
    const row = upiPaymentRow(payment);
    assert.equal(row.verified, false, `${channel}: ${JSON.stringify(hint)}`);
    assert.equal(row.verifiedAmount, 0); assert.equal(row.remainingAmount, 600);
    assert.equal(row.canVerify, true); assert.equal(row.verifiedBy, null); assert.equal(row.verifiedAt, null);
    assert.equal(JSON.stringify(payment), before);
  }
});

test("Operation App mixed channel catch-all, method changes, and legacy duplicate history match Operation App parity", () => {
  const mixedOp = upiPaymentRow({
    amount: 2040, type: "handover", paymentMethod: "mixed",
    paymentBreakdown: { cash: 1000, phonePe: 240, gpay: 800, razorpay: 0 },
    isPhonePeCollected: true, collectedPhonePe: 1040, collectedAmount: 1000,
    collectionHistory: [{ channel: "phonepe", amount: 1040, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at }],
  });
  assert.equal(mixedOp.upiAmount, 1040);
  assert.equal(mixedOp.verifiedAmount, 1040);
  assert.equal(mixedOp.remainingAmount, 0);
  assert.equal(mixedOp.verified, true);
  assert.equal(mixedOp.verification.phonepe.verifiedAmount, 240);
  assert.equal(mixedOp.verification.gpay.verifiedAmount, 800);
  assert.deepEqual(mixedOp.reviewReasons, []);

  const adjusted = upiPaymentRow({
    amount: 500, type: "booking", paymentMethod: "phonepe",
    paymentBreakdown: { cash: 0, phonePe: 500, gpay: 0, razorpay: 0 },
    isCollected: true, collectedAmount: 500, collectedPhonePe: 0,
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at,
      adjustment: { methodFrom: "phonepe", methodTo: "gpay" } }],
  });
  assert.equal(adjusted.verified, true);
  assert.equal(adjusted.verifiedAmount, 500);
  assert.equal(adjusted.remainingAmount, 0);
  assert.deepEqual(adjusted.reviewReasons, []);

  const dupHistory = upiPaymentRow({
    amount: 7500, type: "handover", paymentMethod: "phonepe",
    paymentBreakdown: { cash: 0, phonePe: 7500, gpay: 0, razorpay: 0 },
    isCollected: true, isPhonePeCollected: true, collectedAmount: 7500, collectedPhonePe: 7500,
    lastCollectedAt: at, lastCollectedByName: "Sazzat",
    collectionHistory: [
      { channel: "phonepe", amount: 7500, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at },
      { channel: "phonepe", amount: 7500, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at },
    ],
  });
  assert.equal(dupHistory.verified, true);
  assert.equal(dupHistory.verifiedAmount, 7500);
  assert.equal(dupHistory.remainingAmount, 0);
  assert.deepEqual(dupHistory.reviewReasons, []);
});

test("Operation App collection without nested verification still verifies the recorded digital amount", () => {
  for (const channel of ["phonepe", "gpay", "razorpay"]) {
    const payment = receipt(channel, 600, { source: "operation_app",
      isCollected: true, isPhonePeCollected: true, collectedAmount: 600, collectedPhonePe: 600,
      lastCollectedByName: "Sazzat", lastCollectedAt: at,
      collectionHistory: [{ channel, amount: 600, collectedBy: actor, collectedByName: "Sazzat", collectedAt: at, verification: {} }] });
    const row = upiPaymentRow(payment);
    assert.equal(row.verified, true); assert.equal(row.verifiedAmount, 600); assert.equal(row.remainingAmount, 0);
  }
});

test("genuine nested verification retains its available actor or timestamp", () => {
  for (const proof of [{ verifiedBy: actor, verifiedAt: null }, { verifiedBy: null, verifiedAt: at }]) {
    const row = upiPaymentRow(receipt("gpay", 600, { collectionHistory: [
      { channel: "gpay", amount: 500, verification: proof },
    ] }));
    assert.equal(row.verifiedAmount, 500); assert.equal(row.remainingAmount, 100);
    assert.equal(row.verifiedById, proof.verifiedBy); assert.equal(row.verifiedAt, proof.verifiedAt);
    assert.equal(row.canVerify, true);
  }
});

test("saved full verification preserves Customer App status when collection verification metadata is empty", () => {
  for (const source of [undefined, "customer_app"]) {
    const payment = receipt("razorpay", 600, { source, verificationStatus: "verified",
      collectionHistory: [{ channel: "razorpay", amount: 600, verification: {} }] });
    const before = JSON.stringify(payment), row = upiPaymentRow(payment);
    assert.equal(row.verified, true); assert.equal(row.remainingAmount, 0); assert.equal(row.verifiedAmount, 600);
    assert.equal(row.verifiedById, null); assert.equal(row.verifiedAt, null);
    assert.equal(JSON.stringify(payment), before);
  }
});

test("optional snapshot fields normalize to null without changing verification eligibility or stored data", () => {
  for (const missing of [undefined, null, "", " ", "undefined", "null", "NaN", "Invalid Date", {}, []]) {
    const payment = receipt("gpay", 600, { customer: { fullName: missing, mobileNumber: missing },
      vehicle: { vehicleName: missing, vehicleNumber: missing, vehicleId: missing }, bookingId: missing,
      source: missing, note: missing, transactionId: missing, recordedByName: missing,
      paymentTime: missing, createdBy: missing, verifiedAt: missing });
    const before = JSON.stringify(payment), row = upiPaymentRow(payment);
    assert.deepEqual(row.customer, { fullName: null, mobileNumber: null });
    assert.deepEqual(row.vehicle, { vehicleName: null, vehicleNumber: null, vehicleId: null });
    for (const field of ["bookingId", "source", "note", "transactionId", "recordedByName", "paymentTime", "createdBy", "verifiedAt"])
      assert.equal(row[field], null, field);
    assert.equal(row.verified, false); assert.equal(row.canVerify, true); assert.equal(row.remainingAmount, 600);
    assert.equal(JSON.stringify(payment), before);
  }
  const empty = upiPaymentRow(receipt("gpay", 600, { customer: {}, vehicle: {} }));
  assert.deepEqual(empty.customer, { fullName: null, mobileNumber: null });
  assert.deepEqual(empty.vehicle, { vehicleId: null, vehicleName: null, vehicleNumber: null });
  for (const missing of [undefined, null, [], "", 0]) {
    const row = upiPaymentRow(receipt("gpay", 600, { customer: missing, vehicle: missing }));
    assert.equal(row.customer, null); assert.equal(row.vehicle, null);
  }
});

test("zero values remain actual values while unknown financial amounts and missing references stay null", () => {
  const zero = upiPaymentRow(receipt("gpay", 0, { customer: { mobileNumber: 0 }, vehicle: { vehicleNumber: 0 },
    transactionId: 0, upiLast4: [0, "0000"] }));
  assert.equal(zero.amount, 0); assert.equal(zero.verifiedAmount, 0); assert.equal(zero.remainingAmount, 0);
  assert.equal(zero.customer.mobileNumber, "0"); assert.equal(zero.vehicle.vehicleNumber, "0");
  assert.equal(zero.transactionId, "0"); assert.deepEqual(zero.upiLast4, ["0", "0000"]);
  for (const unknown of [undefined, null, "", "NaN", NaN, Infinity, {}])
    assert.equal(upiPaymentRow(receipt("gpay", 600, { amount: unknown })).amount, null);
  for (const missing of [undefined, null, "", "undefined", {}, NaN])
    assert.equal(upiPaymentRow(receipt("gpay", 600, { upiLast4: missing })).upiLast4, null);
  assert.deepEqual(upiPaymentRow(receipt("gpay", 600, { upiLast4: [] })).upiLast4, []);
});

test("unavailable historical dates and adjustment metadata never create timestamps or change a saved verification", () => {
  for (const invalid of [undefined, null, "", "0", "2026", "2026-02-30T10:00:00Z", "invalid", {}, [], NaN]) {
    const payment = receipt("gpay", 600, { verificationStatus: "verified", createdAt: invalid, updatedAt: invalid,
      paymentDate: invalid, customPaymentDate: invalid, lastCollectedAt: invalid,
      verificationHistory: [verification("gpay", 600, { verifiedAt: invalid, verifiedBy: null, verifiedByName: null,
        adjustment: { methodFrom: {}, methodTo: [], paymentDateFrom: invalid, paymentDateTo: invalid, paymentTimeFrom: "", paymentTimeTo: null } })] });
    const before = JSON.stringify(payment), row = upiPaymentRow(payment);
    for (const field of ["createdAt", "updatedAt", "paymentDate", "customPaymentDate", "verifiedAt"])
      assert.equal(row[field], null, field);
    assert.equal(row.verificationHistory[0].adjustment, null);
    assert.equal(row.verified, true); assert.equal(row.verifiedBy, null); assert.equal(row.remainingAmount, 0);
    assert.equal(JSON.stringify(payment), before);
  }
  const epoch = new Date(0);
  assert.equal(upiPaymentRow(receipt("gpay", 600, { createdAt: epoch })).createdAt, epoch);
});

test("mixed Operation App receipt with cash collected only does not auto-verify uncollected UPI portion", () => {
  const row = upiPaymentRow({
    amount: 1000,
    type: "booking",
    paymentMethod: "mixed",
    paymentBreakdown: { cash: 400, phonePe: 600, gpay: 0, razorpay: 0 },
    source: "operation_app",
    verificationStatus: "verified",
    isCollected: false,
    isPhonePeCollected: false,
    collectedAmount: 400,
    collectedPhonePe: 0,
    lastCollectedAt: at,
    lastCollectedBy: actor,
    lastCollectedByName: "Cash Collector",
    collectionHistory: [{ channel: "cash", amount: 400, collectedBy: actor, collectedAt: at }],
  });
  assert.equal(row.upiAmount, 600);
  assert.equal(row.verified, false);
  assert.equal(row.status, "pending");
  assert.equal(row.displayStatus, "Pending");
  assert.equal(row.verifiedAmount, 0);
  assert.equal(row.remainingAmount, 600);
  assert.equal(row.canVerify, true);
  assert.equal(row.verifiedBy, null);
});

test("partial digital collection counts recorded partial amount without auto-verifying full balance via stale status", () => {
  const row = upiPaymentRow({
    amount: 1000,
    type: "booking",
    paymentMethod: "phonepe",
    paymentBreakdown: { cash: 0, phonePe: 1000, gpay: 0, razorpay: 0 },
    source: "operation_app",
    verificationStatus: "verified",
    isCollected: true,
    isPhonePeCollected: false,
    collectedAmount: 400,
    collectedPhonePe: 400,
    lastCollectedAt: at,
    lastCollectedByName: "Staff A",
    collectionHistory: [],
  });
  assert.equal(row.verified, false);
  assert.equal(row.status, "partially_verified");
  assert.equal(row.verifiedAmount, 400);
  assert.equal(row.remainingAmount, 600);
  assert.equal(row.canVerify, true);
});
