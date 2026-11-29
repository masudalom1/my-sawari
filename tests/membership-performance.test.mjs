import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp } from "./helpers/harness.mjs";
import { buildMembershipListPipeline, listMemberships, parseMembershipFilters } from "../src/services/membershipManagement.service.js";

let ctx, Membership, Customer, User, docs;
const NOW = new Date("2026-11-29T12:00:00Z");
const DAY = 86400000;
const walk = (node, visit) => {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
};
function metrics(plan) {
  const cursor = plan.stages?.find((stage) => stage.$cursor)?.$cursor || plan;
  const indexes = new Set();
  walk(cursor.queryPlanner.winningPlan, (node) => { if (node.indexName) indexes.add(node.indexName); });
  return { indexes: [...indexes], documents: cursor.executionStats.totalDocsExamined, keys: cursor.executionStats.totalKeysExamined };
}

before(async () => {
  ctx = await startTestApp();
  Membership = (await import("../src/models/membership.model.js")).default;
  Customer = (await import("../src/models/customer.model.js")).default;
  User = (await import("../src/models/user.model.js")).default;
  await Membership.createIndexes(); // Isolated test database; no production DDL.
  const origin = Date.parse("2026-01-01T06:00:00Z");
  docs = Array.from({ length: 5000 }, (_, index) => ({
    _id: new ctx.mongoose.Types.ObjectId(), customerId: new ctx.mongoose.Types.ObjectId(), membershipId: `MEM-PERFORMANCE-${index}`,
    customerName: `Customer ${index}`, plan: "plus", createdBy: "customer_app",
    createdAt: new Date(origin + (index % 365) * DAY), activatedAt: new Date(origin), expiresAt: new Date(origin + (index % 365 + 365) * DAY),
    totalSaved: index, payment: { amount: 1999, status: "completed", paidAt: new Date(origin), privateSentinel: "DO_NOT_RETURN_PAYMENT", paymentBreakdown: { cash: 1999, privateSentinel: "DO_NOT_RETURN_BREAKDOWN" } },
    privateSentinel: "DO_NOT_RETURN_MEMBERSHIP",
  }));
  await Membership.collection.insertMany(docs);
});
after(async () => { await ctx?.stop(); });

test("existing date and unique relationship indexes bound membership reads without new indexes", async (t) => {
  for (const [query, index] of [
    [{ dateField: "createdAt", from: "2026-09-01", to: "2026-09-07" }, "createdAt_-1"],
    [{ dateField: "expiresAt", from: "2027-09-01", to: "2027-09-07" }, "expiresAt_-1"],
    [{ membershipId: docs[2000].membershipId }, "membershipId_1"],
    [{ customerId: String(docs[2000].customerId) }, "customerId_1"],
  ]) {
    const filters = parseMembershipFilters(query);
    const plan = await Membership.aggregate(buildMembershipListPipeline(filters, NOW)).option({ maxTimeMS: 30000 }).explain("executionStats");
    const result = metrics(plan);
    t.diagnostic(`${index}: ${JSON.stringify(result)}`);
    assert.ok(result.indexes.includes(index), index);
    assert.ok(result.documents < 150, `${index} examined ${result.documents} of ${docs.length} documents`);
    const page = await listMemberships(filters, NOW);
    assert.ok(page.pagination.total > 0);
    assert.ok(page.rows.length <= 25);
  }
});

test("bounded pages use one aggregation and project only supported record fields", async (t) => {
  const aggregate = Membership.aggregate;
  t.mock.method(Membership, "aggregate", function (...args) { return aggregate.apply(this, args); });
  t.mock.method(Customer, "find", () => { throw new Error("N+1 customer query"); });
  t.mock.method(User, "find", () => { throw new Error("N+1 creator query"); });
  for (const limit of ["10", "100"]) {
    const before = Membership.aggregate.mock.callCount();
    const page = await listMemberships(parseMembershipFilters({ limit }), NOW);
    assert.equal(Membership.aggregate.mock.callCount() - before, 1);
    assert.equal(page.pagination.total, 5000);
    assert.equal(page.rows.length, Number(limit));
  }
  const [raw] = await Membership.aggregate(buildMembershipListPipeline(parseMembershipFilters({ limit: "1" }), NOW));
  assert.equal(JSON.stringify(raw).includes("DO_NOT_RETURN"), false);
});
