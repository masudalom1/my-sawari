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
  collectionHistory: [{ channel, amount, collectedBy: actor, collectedByName: "Historical staff", collectedAt: at }],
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

test("customer-app Razorpay evidence is visible but does not invent staff or prove gateway capture", () => {
  const payment = receipt("razorpay", 1, {
    source: "customer_app", verificationStatus: "verified", transactionId: "pay_TestReference",
    createdBy: null,
    collectionHistory: [{ channel: "razorpay", amount: 1, collectedBy: "Customer name",
      collectedByName: "Customer App (Razorpay Verified)", collectedAt: at }],
  });
  const before = JSON.stringify(payment);
  const row = upiPaymentRow(payment);
  assert.equal(row.verified, false);
  assert.equal(row.verifiedAmount, 0);
  assert.equal(row.remainingAmount, 1);
  assert.equal(row.canVerify, false);
  assert.deepEqual(row.verification.razorpay.history, []);
  const evidence = row.verification.razorpay.collectionEvidence;
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].source, "gateway_collection");
  assert.equal(evidence[0].reference, "pay_TestReference");
  assert.equal(evidence[0].recordedAt, at);
  assert.ok(row.reviewReasons.some(r => r.includes("Confirm gateway capture")));
  assert.ok(row.reviewReasons.some(r => r.includes("not proof of staff verification")));
  assert.ok(!row.reviewReasons.some(r => r.includes("Recorded phonepe")));
  assert.equal(JSON.stringify(payment), before);
});

test("reference and collection flags alone never verify a gateway payment", () => {
  const row = upiPaymentRow(receipt("razorpay", 1, {
    transactionId: "pay_TestReference", collectionHistory: [],
    source: "customer_app", verificationStatus: "verified",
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
  const row = upiPaymentRow(receipt("gpay", 300, { paymentMethod: "Google Pay",
    collectionHistory: [{ channel: "Google Pay", amount: 300, collectedBy: actor, collectedAt: at }],
  }));
  assert.equal(row.verifiedAmount, 300);
  assert.equal(row.verification.gpay.history.length, 1);
  assert.deepEqual(row.reviewReasons, []);
});
