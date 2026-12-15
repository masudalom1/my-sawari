import { test } from "node:test";
import assert from "node:assert/strict";
import { READ_POLICIES, vehicleRevenuePolicy } from "../src/realtime/readPolicies.js";
import { topicsFor, topicsForWriteRequest, trackWriteRequests, getGeneration } from "../src/realtime/changeFeed.js";
import { EventEmitter } from "node:events";
import Refund from "../src/models/refundRequest.model.js";
import ReferralQR from "../src/models/ReferralQR.js";
import QrTemplate from "../src/models/qrTemplate.model.js";

test("resource policies use short operational ages and longer reference/history ages with explicit permission dependencies", () => {
  assert.ok(READ_POLICIES.activeRentals.maxAgeMs < READ_POLICIES.expenses.maxAgeMs);
  assert.ok(READ_POLICIES.bookings.maxAgeMs < READ_POLICIES.historicalBookings.maxAgeMs);
  assert.ok(READ_POLICIES.vehicleRevenue.maxAgeMs < READ_POLICIES.historicalRevenue.maxAgeMs);
  assert.ok(READ_POLICIES.qrTemplates.maxAgeMs >= 300_000);
  for (const policy of Object.values(READ_POLICIES)) {
    assert.ok(policy.maxAgeMs > 0); assert.ok(policy.topics.includes("permissions")); assert.equal(policy.distributed, true);
  }
  for (const authoritative of ["paymentVerification", "refundApproval", "bookingAvailability", "walletBalance", "permissions"]) assert.equal(READ_POLICIES[authoritative], undefined);
});

test("only explicit valid past vehicle-revenue ranges receive the historical policy", () => {
  const now = new Date("2026-12-13T12:00:00Z");
  const policy = query => vehicleRevenuePolicy({ query }, now);
  assert.equal(policy({ from: "2026-11-01", to: "2026-11-30" }), READ_POLICIES.historicalRevenue);
  for (const query of [{}, { from: "2026-12-01", to: "2026-12-13" }, { from: "2026-11-01", to: "2026-12-31" },
    { from: "2026-02-30", to: "2026-03-01" }, { from: "2026-12-10", to: "2026-12-01" }]) assert.equal(policy(query), READ_POLICIES.vehicleRevenue);
  assert.equal(READ_POLICIES.bookingRevenue.maxAgeMs, 30_000, "mixed quick totals cannot use the historical TTL");
  assert.ok(READ_POLICIES.cancelledBookings.topics.includes("vehicles"), "cancelled-booking searches and display names join Vehicle");
});

test("committed change topics use the actual refund and QR collection names", () => {
  for (const [model, topic] of [[Refund, "refunds"], [ReferralQR, "qrCodes"], [QrTemplate, "qrTemplates"]]) {
    for (const operationType of ["insert", "update", "replace", "delete"]) assert.deepEqual(topicsFor({ ns: { coll: model.collection.name }, operationType }), [topic]);
  }
});

test("mutation dependencies do not evict unrelated resource families", () => {
  for (const [path, expected] of [["/api/v1/expenses/id/approve", ["expenses"]], ["/api/v1/qr/templates/id/default", ["qrTemplates"]],
    ["/api/v1/service/id", ["serviceTasks"]], ["/api/v1/memberships/id/revoke", ["memberships", "payments"]]]) {
    assert.deepEqual(topicsForWriteRequest(path), expected);
  }
  assert.ok(topicsForWriteRequest("/api/v1/leads/id/cancel").includes("refunds"));
  assert.ok(topicsForWriteRequest("/api/v1/refund-requests/id/approve").includes("payments"));
  assert.ok(!topicsForWriteRequest("/api/v1/refund-requests/id/approve").includes("expenses"));
});

test("staff metadata changes refresh named references while login and balance-only fields do not", () => {
  const change = updatedFields => topicsFor({ ns: { coll: "users" }, operationType: "update", updateDescription: { updatedFields } });
  assert.ok(change({ fullName: "private" }).includes("staff"));
  assert.ok(!JSON.stringify(change({ fullName: "private" })).includes("private"));
  assert.deepEqual(change({ "collectionStats.cash.amount": 20 }), ["users"]);
  assert.deepEqual(change({ lastLoginAt: new Date() }), ["users"]);
});

test("read-only token refresh does not publish writes or invalidate authorization caches", async () => {
  const res = new EventEmitter(); res.statusCode = 200; res.end = () => {};
  const end = res.end, generation = getGeneration(); let passed = 0;
  trackWriteRequests({ method: "POST", originalUrl: "/api/v1/auth/refresh-token" }, res, () => passed++);
  assert.equal(passed, 1); assert.equal(res.end, end);
  res.end(); res.emit("finish"); await new Promise(resolve => setImmediate(resolve));
  assert.equal(getGeneration(), generation);
});
