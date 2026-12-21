import { test } from "node:test";
import assert from "node:assert/strict";
import { readVehicleOwnerSummary, vehicleOwnerSummaryKey, validOwnerSummary, VEHICLE_OWNER_SUMMARY_TTL_MS } from "../src/realtime/vehicleOwnerReadCache.js";

const req = { user: { _id: "user-a", role: "ADMIN", businessName: "Company A", company: "company-a" }, get: () => "Bearer test-session" };
const filter = { company: { $in: ["company-a"] }, month: 11, year: 2026 };
const access = { effectivePermissions: { "page.vehicleOwners.view": true }, permissionRevision: 1 };
const data = { month: 11, year: 2026, totalLinkedVehicles: 2, totalOwnerRecords: 2, totalCarRent: 11000,
  totalPayable: 7950, totalActualAmountPaid: 7950, totalExpenses: 3050, totalBalance: 0, totalExtraPayment: 0,
  totalExcessDeductionCredit: 0, paidRecords: 2, unpaidRecords: 0, partiallyPaidRecords: 0, overpaidRecords: 0 };

test("summary keys separate users, sessions, authorization and financial filters", () => {
  const key = vehicleOwnerSummaryKey(req, filter, "", access);
  for (const [request, filters, search, permissions] of [
    [{ ...req, user: { ...req.user, _id: "user-b" } }, filter, "", access],
    [{ ...req, get: () => "Bearer another-session" }, filter, "", access],
    [{ ...req, user: { ...req.user, businessName: "Company B" } }, filter, "", access],
    [req, filter, "", { ...access, permissionRevision: 2 }],
    [req, filter, "", { effectivePermissions: { ...access.effectivePermissions, "page.vehicleOwners.viewBank": true } }],
    [req, { ...filter, month: 12 }, "", access], [req, filter, "Owner search", access],
  ]) assert.notEqual(vehicleOwnerSummaryKey(request, filters, search, permissions), key);
  assert.doesNotMatch(key, /Bearer|test-session/);
});

test("only bounded aggregate numbers enter the existing Redis cache and warm reads reuse them", async () => {
  let stored, reads = 0, policy;
  const cache = { readThrough: async (_key, compute, options) => {
    policy = options;
    if (stored) return { value: stored, source: "redis" };
    stored = await compute(); return { value: stored, source: "miss" };
  } };
  const source = async () => { reads++; return { ...data, accountNumber: "001234567890", ownerName: "Private Owner" }; };
  const first = await readVehicleOwnerSummary(req, filter, "", access, source, { enabled: true, cache });
  const warm = await readVehicleOwnerSummary(req, filter, "", access, source, { enabled: true, cache });
  assert.deepEqual(first.data, data); assert.deepEqual(warm.data, data); assert.equal(warm.source, "redis"); assert.equal(reads, 1);
  assert.equal(policy.maxAgeMs, VEHICLE_OWNER_SUMMARY_TTL_MS); assert.equal(policy.maxAgeMs, 10000);
  assert.deepEqual(policy.topics, ["vehicleOwners", "vehicles", "users", "staff", "permissions", "expenses", "maintenances"]); assert.equal(policy.isCurrent(), true);
  assert.doesNotMatch(stored, /account|Private Owner|001234567890/);
  assert.equal(validOwnerSummary(JSON.stringify({ ...data, ownerName: "Unexpected" })), false);
  assert.equal(validOwnerSummary(JSON.stringify({ ...data, totalBalance: -1 })), false);
  assert.equal(validOwnerSummary(JSON.stringify({ ...data, totalPayable: -30 })), true, "owner-rent credits can make net payable negative");
});

test("unhealthy change streams bypass Redis and outages reuse the authoritative computation once", async () => {
  let sourceCalls = 0;
  const source = async () => { sourceCalls++; return data; };
  const noCache = { readThrough: () => { throw new Error("Must not read Redis"); } };
  assert.equal((await readVehicleOwnerSummary(req, filter, "", access, source, { enabled: false, cache: noCache })).source, "bypass");
  assert.equal(sourceCalls, 1);
  const broken = { readThrough: async (_key, compute) => { await compute(); throw new Error("Redis unavailable after MongoDB read"); } };
  assert.deepEqual((await readVehicleOwnerSummary(req, filter, "", access, source, { enabled: true, cache: broken })).data, data);
  assert.equal(sourceCalls, 2, "Redis failure must not repeat the MongoDB aggregation");
  const invalid = { readThrough: async () => ({ value: JSON.stringify({ ...data, accountNumber: "unsafe" }), source: "redis" }) };
  assert.deepEqual((await readVehicleOwnerSummary(req, filter, "", access, source, { enabled: true, cache: invalid })).data, data);
  const unavailable = new Error("MongoDB source unavailable");
  await assert.rejects(readVehicleOwnerSummary(req, filter, "", access, async () => { throw unavailable; }, { enabled: true, cache: broken }), error => error === unavailable);
});
