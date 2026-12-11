import { test } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { upiPaymentRow } from "../src/services/upiVerification.service.js";
import { collectedOf } from "../src/utils/revenue.utils.js";

const actor = new mongoose.Types.ObjectId();
const at = new Date("2026-12-09T12:00:00Z");
const receipt = (channel, amount, extra = {}) => ({
  amount, type: "booking", paymentMethod: channel,
  paymentBreakdown: { cash: 0, phonePe: 0, gpay: 0, razorpay: 0, [channel === "phonepe" ? "phonePe" : channel]: amount },
  collectedAmount: amount, collectedPhonePe: amount,
  isCollected: true, isPhonePeCollected: true,
  collectionHistory: [{ channel, amount, collectedBy: actor, collectedByName: "Historical staff", collectedAt: at,
    verification: { verifiedBy: actor, verifiedByName: "Historical staff", verifiedAt: at } }],
  ...extra,
});

for (const channel of ["gpay", "razorpay"]) {
  test(`pure ${channel} legacy mirror belongs to its audited channel without mutating money or audit`, () => {
    const payment = receipt(channel, 300);
    const before = JSON.stringify(payment), revenue = collectedOf(payment, 300);
    const row = upiPaymentRow(payment);
    assert.deepEqual(row.reviewReasons, []);
    assert.equal(row.verification.phonepe.amount, 0);
    assert.equal(row.verification.phonepe.verifiedAmount, 0);
    assert.equal(row.verification[channel].verifiedAmount, 300);
    assert.equal(row.verifiedAmount, 300);
    assert.equal(row.remainingAmount, 0);
    assert.equal(row.verified, true);
    assert.equal(JSON.stringify(payment), before);
    assert.equal(collectedOf(payment, 300), revenue);
  });
}

test("saved Customer App verified status needs no staff, reference or historical timestamp", () => {
  for (const collectedAt of [at, null, undefined]) {
    const payment = receipt("razorpay", 1, {
      source: "customer_app", verificationStatus: "verified", transactionId: "",
      createdBy: null, recordedByName: "Customer App",
      collectionHistory: [{ channel: "razorpay", amount: 1,
        collectedByName: "Customer App (Razorpay Verified)", collectedAt }],
    });
    const before = JSON.stringify(payment);
    const row = upiPaymentRow(payment);
    assert.equal(row.verified, true);
    assert.equal(row.verificationStatus, "verified");
    assert.equal(row.verifiedAmount, 1);
    assert.equal(row.remainingAmount, 0);
    assert.equal(row.canVerify, false);
    assert.equal(row.verification.razorpay.history.length, 1);
    assert.deepEqual(row.verification.razorpay.collectionEvidence, []);
    assert.equal(row.verifiedBy, null);
    assert.equal(row.verifiedByLabel, "Customer App");
    assert.equal(row.verifiedAt, collectedAt ?? null);
    assert.equal(row.verificationMethod, "Saved payment verification");
    assert.deepEqual(row.reviewReasons, []);
    assert.equal(JSON.stringify(payment), before);
  }
});

test("saved verified status does not require or fabricate collection history", () => {
  const payment = receipt("razorpay", 1, { source: "customer_app", verificationStatus: "verified", collectionHistory: [] });
  const row = upiPaymentRow(payment);
  assert.equal(row.verified, true);
  assert.equal(row.verifiedAmount, 1);
  assert.equal(row.remainingAmount, 0);
  assert.equal(row.verifiedAt, null);
  assert.deepEqual(row.verification.razorpay.history, []);
  assert.deepEqual(row.reviewReasons, []);
});

test("reference and collection flags alone do not replace a missing saved status", () => {
  const row = upiPaymentRow(receipt("razorpay", 1, {
    transactionId: "pay_TestReference", collectionHistory: [], source: "customer_app",
  }));
  assert.equal(row.verifiedAmount, 0);
  assert.equal(row.canVerify, false);
  assert.ok(row.reviewReasons.length > 0);
});

test("contradictory counters, explicit wrong-channel events and mixed splits remain reviewable", () => {
  const cases = [
    receipt("gpay", 300, { collectedPhonePe: 301 }),
    receipt("gpay", 300, { collectedPhonePe: 100 }),
    receipt("gpay", 300, { collectionHistory: [{ channel: "phonepe", amount: 300, collectedBy: actor, collectedAt: at }] }),
    receipt("gpay", 300, { paymentMethod: "mixed", paymentBreakdown: { gpay: 200, phonePe: 100 } }),
    receipt("gpay", 300, { paymentBreakdown: { gpay: 299 } }),
    receipt("gpay", 300, { collectedPhonePe: -1 }),
  ];
  for (const payment of cases) {
    const row = upiPaymentRow(payment);
    assert.ok(row.reviewReasons.length > 0);
    assert.equal(row.canVerify, false);
  }
});

test("counter-only collections remain unverified and incomplete audit timestamps are not filled", () => {
  for (const extra of [{ collectionHistory: [] },
    { collectionHistory: [{ channel: "gpay", amount: 300, collectedAt: at }] },
    { collectionHistory: [{ channel: "gpay", amount: 300, collectedBy: actor }] }]) {
    const row = upiPaymentRow(receipt("gpay", 300, extra));
    assert.equal(row.verifiedAmount, 0);
    assert.equal(row.canVerify, false);
  }
  const row = upiPaymentRow(receipt("gpay", 300, {
    collectionHistory: [{ channel: "gpay", amount: 300, collectedBy: actor, collectedAt: "invalid" }],
  }));
  assert.equal(row.verification.gpay.collectionEvidence[0].recordedAt, null);
});

test("historical staff IDs remain valid without populating a deleted employee", () => {
  const row = upiPaymentRow(receipt("phonepe", 300));
  assert.equal(row.verifiedAmount, 300);
  assert.equal(row.verification.phonepe.history[0].collectedByName, "Historical staff");
  assert.deepEqual(row.reviewReasons, []);
});

test("existing channel aliases normalize consistently in allocation and audit history", () => {
  const row = upiPaymentRow(receipt("gpay", 300, { paymentMethod: "Google Pay", verificationStatus: "verified",
    collectionHistory: [{ channel: "Google Pay", amount: 300, collectedBy: actor, collectedAt: at }],
  }));
  assert.equal(row.verifiedAmount, 300);
  assert.equal(row.verification.gpay.history.length, 1);
  assert.deepEqual(row.reviewReasons, []);
});

test("a stale collected flag cannot block the remaining audited partial amount", () => {
  const payment = receipt("gpay", 600, { verificationStatus: "partially_verified", collectedAmount: 500, collectedPhonePe: 500,
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: actor, collectedByName: "Historical staff", collectedAt: at }] });
  const row = upiPaymentRow(payment);
  assert.equal(row.verifiedAmount, 500);
  assert.equal(row.remainingAmount, 100);
  assert.equal(row.canVerify, true);
  assert.equal(row.verified, false);
  assert.equal(row.verification.gpay.history[0].amount, 500);
  assert.deepEqual(row.reviewReasons, []);
});

test("missing optional counters, dates, staff names and display fields defer to the valid ledger", () => {
  for (const channel of ["phonepe", "gpay", "razorpay"]) {
    const payment = receipt(channel, 600, { verificationStatus: "partially_verified", collectedAmount: undefined, collectedPhonePe: null,
      createdBy: null, createdAt: undefined, paymentDate: null,
      collectionHistory: [{ channel, amount: 500, collectedBy: actor, collectedAt: at }] });
    const row = upiPaymentRow(payment);
    assert.equal(row.verifiedAmount, 500);
    assert.equal(row.remainingAmount, 100);
    assert.equal(row.canVerify, true);
    assert.equal(row.createdAt, null);
    assert.equal(row.paymentDate, null);
    assert.deepEqual(row.reviewReasons, []);
  }
});

test("a full recorded collection with only a partial staff audit still requires reconciliation", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { verificationStatus: "partially_verified",
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: actor, collectedAt: at }],
  }));
  assert.equal(row.verifiedAmount, 500);
  assert.equal(row.canVerify, false);
  assert.ok(row.reviewReasons.length > 0);
});

test("failed, pending, missing and other-source statuses do not inherit Customer App attribution", () => {
  const saved = receipt("razorpay", 1, { source: "customer_app", verificationStatus: "verified",
    collectionHistory: [{ channel: "razorpay", amount: 1, collectedBy: "Customer", collectedAt: at }] });
  for (const extra of [{ verificationStatus: "failed" }, { verificationStatus: "pending" },
    { verificationStatus: undefined }]) {
    const row = upiPaymentRow({ ...saved, ...extra });
    assert.equal(row.verifiedAmount, 0);
    assert.equal(row.verified, false);
    assert.equal(row.verifiedByLabel, null);
    assert.equal(row.verificationMethod, null);
    assert.ok(row.reviewReasons.length > 0);
  }
});

test("other saved verified sources retain a manual display rather than Customer App attribution", () => {
  for (const source of ["operation_app", undefined]) {
    const row = upiPaymentRow(receipt("razorpay", 1, { source, verificationStatus: "verified", collectionHistory: [] }));
    assert.equal(row.status, "verified");
    assert.equal(row.displayStatus, "Verified");
    assert.equal(row.verifiedAmount, 1);
    assert.equal(row.verifiedByLabel, null);
    assert.equal(row.verification.razorpay.verificationSource, "staff");
  }
});

test("saved status never hides invalid allocation, over-recording or duplicate collection events", () => {
  const entry = { _id: new mongoose.Types.ObjectId(), channel: "razorpay", amount: 1 };
  for (const extra of [{ amount: 2 }, { collectedAmount: 2 }, { collectionHistory: [entry, entry] },
    { collectionHistory: [{ channel: "phonepe", amount: 1 }] }]) {
    const row = upiPaymentRow(receipt("razorpay", 1, { source: "customer_app", verificationStatus: "verified", ...extra }));
    assert.equal(row.verified, false);
    assert.equal(row.canVerify, false);
    assert.ok(row.financialReviewReasons.length > 0);
  }
});

test("optional historical metadata normalizes to null without blocking the outstanding balance", () => {
  const payment = receipt("gpay", 600, { verificationStatus: "partially_verified",
    collectedAmount: 500, collectedPhonePe: 500,
    transactionId: {}, upiLast4: [null, {}, "1234"], createdBy: undefined,
    paymentDate: "invalid", customPaymentDate: {}, createdAt: "invalid",
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: { _id: actor },
      collectedByName: {}, collectedAt: at, note: {} }],
  });
  const before = JSON.stringify(payment);
  const row = upiPaymentRow(payment);
  assert.equal(row.canVerify, true);
  assert.equal(row.verifiedAmount, 500);
  assert.equal(row.remainingAmount, 100);
  assert.deepEqual(row.reviewReasons, []);
  for (const key of ["createdBy", "createdAt", "paymentDate", "customPaymentDate", "effectivePaymentDate", "verifiedBy", "transactionId"])
    assert.equal(row[key], null, key);
  assert.deepEqual(row.upiLast4, ["1234"]);
  assert.equal(row.verification.gpay.history[0].collectedByName, null);
  assert.equal(row.verification.gpay.history[0].note, null);
  assert.equal(JSON.stringify(payment), before);
});

test("missing manual proof remains collection evidence with null metadata", () => {
  for (const missing of [{ collectedBy: null }, { collectedAt: null }]) {
    const row = upiPaymentRow(receipt("gpay", 100, {
      collectionHistory: [{ channel: "gpay", amount: 100, collectedBy: actor,
        collectedAt: at, ...missing }],
    }));
    assert.equal(row.verifiedAmount, 0);
    assert.equal(row.canVerify, false);
    assert.equal(row.verification.gpay.history.length, 0);
    assert.equal(row.verification.gpay.collectionEvidence[0].recordedByName, null);
    assert.equal(row.verification.gpay.collectionEvidence[0].note, null);
    assert.equal(row.verification.gpay.collectionEvidence[0].reference, null);
  }
});

test("absent payment amount is null and remains financially invalid", () => {
  const row = upiPaymentRow(receipt("gpay", 100, { amount: undefined }));
  assert.equal(row.amount, null);
  assert.equal(row.canVerify, false);
  assert.equal(row.verified, false);
});


test("over-verification stays visible as a negative balance and cannot be verified", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { verificationStatus: "verified", collectedAmount: 700, collectedPhonePe: 0,
    collectionHistory: [{ channel: "gpay", amount: 700, collectedBy: actor, collectedAt: at }] }));
  assert.equal(row.remainingAmount, -100);
  assert.equal(row.verification.gpay.remainingAmount, -100);
  assert.equal(row.verifiedAmount, 700);
  assert.equal(row.canVerify, false);
  assert.equal(row.verified, false);
  assert.ok(row.financialReviewReasons.some(reason => reason.includes("Verified gpay")));
});

test("duplicate event IDs never count as two valid verification events", () => {
  const entry = { _id: new mongoose.Types.ObjectId(), channel: "gpay", amount: 300, collectedBy: actor, collectedAt: at };
  const row = upiPaymentRow(receipt("gpay", 600, { verificationStatus: "partially_verified", collectionHistory: [entry, { ...entry }] }));
  assert.equal(row.verifiedAmount, 300);
  assert.equal(row.verification.gpay.history.length, 1);
  assert.equal(row.canVerify, false);
  assert.ok(row.financialReviewReasons.some(reason => reason.includes("Duplicate")));
});


test("saved Customer App status applies across channels without requiring staff identity", () => {
  for (const channel of ["phonepe", "gpay", "razorpay"]) {
    const payment = receipt(channel, 600, { source: "customer_app", verificationStatus: "verified",
      collectionHistory: [{ channel, amount: 500, collectedBy: actor, collectedByName: "Actual employee", collectedAt: at }],
      collectedAmount: 500, collectedPhonePe: channel === "phonepe" ? 500 : 0 });
    const before = JSON.stringify(payment);
    const row = upiPaymentRow(payment);
    assert.equal(row.status, "verified");
    assert.equal(row.displayStatus, "Verified");
    assert.equal(row.verifiedByLabel, "Customer App");
    assert.equal(row.verifiedBy, null);
    assert.equal(row.verifiedAmount, 600);
    assert.equal(row.remainingAmount, 0);
    assert.deepEqual(row.reviewReasons, []);
    assert.equal(row.verification[channel].history[0].collectedByName, "Actual employee");
    assert.equal(JSON.stringify(payment), before);
  }
});

test("saved manual verification normalizes historical display fields without inventing events", () => {
  for (const metadata of [{}, { lastCollectedByName: "Historical employee", lastCollectedAt: at }]) {
    const payment = receipt("gpay", 300, { source: "operation_app", verificationStatus: "verified",
      collectionHistory: [], ...metadata });
    const before = JSON.stringify(payment), row = upiPaymentRow(payment);
    assert.equal(row.status, "verified");
    assert.equal(row.displayStatus, "Verified");
    assert.equal(row.verifiedByLabel, metadata.lastCollectedByName ?? null);
    assert.equal(row.verifiedAt, metadata.lastCollectedAt ?? null);
    assert.equal(row.verifiedAmount, 300);
    assert.equal(row.remainingAmount, 0);
    assert.equal(row.canVerify, false);
    assert.deepEqual(row.reviewReasons, []);
    assert.deepEqual(row.verification.gpay.history, []);
    assert.equal(JSON.stringify(payment), before);
  }
});

test("missing, null, empty and pending saved statuses allow an untouched receipt to be verified", () => {
  for (const verificationStatus of [undefined, null, "", "pending"]) {
    const row = upiPaymentRow(receipt("gpay", 500, { verificationStatus, collectedAmount: 0, collectedPhonePe: 0,
      isCollected: false, isPhonePeCollected: false, collectionHistory: [] }));
    assert.equal(row.status, "pending");
    assert.equal(row.displayStatus, "Pending");
    assert.equal(row.canVerify, true);
    assert.equal(row.verifiedAmount, 0);
    assert.equal(row.remainingAmount, 500);
    assert.equal(row.verifiedByLabel, null);
  }
});

test("legitimate manual partial history overrides a stale full verification status", () => {
  const row = upiPaymentRow(receipt("gpay", 600, { source: "operation_app", verificationStatus: "verified",
    collectedAmount: 500, collectedPhonePe: 500,
    collectionHistory: [{ channel: "gpay", amount: 500, collectedBy: actor, collectedByName: "Prior employee", collectedAt: at }] }));
  assert.equal(row.status, "partially_verified");
  assert.equal(row.displayStatus, "Partially Verified");
  assert.equal(row.verifiedAmount, 500);
  assert.equal(row.remainingAmount, 100);
  assert.equal(row.canVerify, true);
  assert.equal(row.verifiedByLabel, "Prior employee");
});


for (const channel of ["gpay", "razorpay"]) {
  test(`legacy ${channel} counters never allocate PhonePe when the other counter is missing`, () => {
    for (const collectedAmount of [undefined, null, 0]) {
      const payment = receipt(channel, 300, { collectedAmount });
      const before = JSON.stringify(payment), revenue = collectedOf(payment, 300);
      const row = upiPaymentRow(payment);
      assert.deepEqual(Object.values(row.verification).map(part => part.amount), channel === "gpay" ? [0, 300, 0] : [0, 0, 300]);
      assert.equal(row.verification.phonepe.verifiedAmount, 0);
      assert.equal(row.verifiedAmount, 300);
      assert.deepEqual(row.reviewReasons, []);
      assert.equal(JSON.stringify(payment), before);
      assert.equal(collectedOf(payment, 300), revenue);
    }
  });

  test(`legacy ${channel} counter-only or inconsistent totals remain reviewable on the actual channel`, () => {
    for (const extra of [{ collectedAmount: 0, collectionHistory: [] },
      { collectedPhonePe: 100 }, { collectedPhonePe: 301 }]) {
      const payment = receipt(channel, 300, extra), before = JSON.stringify(payment);
      const row = upiPaymentRow(payment);
      assert.equal(row.verification.phonepe.amount, 0);
      assert.equal(row.verification.phonepe.verifiedAmount, 0);
      assert.equal(row.verification[channel].amount, 300);
      assert.equal(row.canVerify, false);
      assert.ok(row.reviewReasons.length > 0);
      assert.ok(!row.reviewReasons.some(reason => reason.includes("Recorded phonepe amount")));
      assert.equal(JSON.stringify(payment), before);
    }
  });
}

test("an ambiguous legacy digital counter does not allocate PhonePe in a split without PhonePe", () => {
  const payment = receipt("gpay", 600, { paymentMethod: "mixed",
    paymentBreakdown: { cash: 100, phonePe: 0, gpay: 200, razorpay: 300 },
    collectedAmount: 100, collectedPhonePe: 500, isCollected: true,
    collectionHistory: [
      { channel: "cash", amount: 100, collectedBy: actor, collectedAt: at },
      { channel: "gpay", amount: 200, collectedBy: actor, collectedAt: at },
      { channel: "razorpay", amount: 300, collectedBy: actor, collectedAt: at },
    ],
  });
  const before = JSON.stringify(payment), revenue = collectedOf(payment, 600);
  const row = upiPaymentRow(payment);
  assert.deepEqual(Object.values(row.verification).map(part => part.amount), [0, 200, 300]);
  assert.equal(row.verifiedAmount, 500);
  assert.equal(row.upiAmount, 500);
  assert.equal(row.canVerify, false);
  assert.ok(row.reviewReasons.some(reason => reason.includes("cannot be assigned to the split")));
  assert.ok(!row.reviewReasons.some(reason => reason.includes("Recorded phonepe amount")));
  assert.equal(JSON.stringify(payment), before);
  assert.equal(collectedOf(payment, 600), revenue);
});

test("an explicit PhonePe history entry conflicting with the breakdown remains a genuine warning", () => {
  const row = upiPaymentRow(receipt("razorpay", 1, { collectionHistory: [
    { channel: "phonepe", amount: 1, collectedBy: actor, collectedAt: at },
  ] }));
  assert.equal(row.verification.phonepe.amount, 0);
  assert.equal(row.verification.razorpay.amount, 1);
  assert.ok(row.reviewReasons.some(reason => reason.includes("Recorded phonepe amount")));
  assert.equal(row.canVerify, false);
});


test("legacy placeholder strings normalize to null instead of fabricated metadata", () => {
  const row = upiPaymentRow(receipt("gpay", 300, { verificationStatus: "verified", source: " undefined ",
    recordedByName: "null", transactionId: "[object Object]", upiLast4: ["undefined", null, "5931"],
    lastCollectedByName: "undefined", paymentTime: "undefined",
    collectionHistory: [{ channel: "gpay", amount: 300, collectedByName: "undefined", collectedAt: null, note: "null" }] }));
  assert.equal(row.verified, true);
  for (const field of ["source", "recordedByName", "transactionId", "verifiedBy", "verifiedByLabel", "verifiedAt"])
    assert.equal(row[field], null, field);
  assert.deepEqual(row.upiLast4, ["5931"]);
  const entry = row.verification.gpay.history[0];
  assert.equal(entry.collectedBy, null);
  assert.equal(entry.collectedByName, null);
  assert.equal(entry.collectedAt, null);
  assert.equal(entry.note, null);
  assert.deepEqual(row.reviewReasons, []);
});
