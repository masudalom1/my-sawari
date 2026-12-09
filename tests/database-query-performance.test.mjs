import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestApp } from "./helpers/harness.mjs";
import { READ_PERFORMANCE_INDEXES, planReadIndexes } from "../src/config/readPerformanceIndexes.js";
import { explainSummary } from "../scripts/lib/explainSummary.mjs";

test("measured read indexes preserve results and existing financial/unique indexes", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { mongoose } = ctx, db = mongoose.connection.db, N = 6000;
  const oid = value => new mongoose.Types.ObjectId(value.toString(16).padStart(24, "0"));
  const owners = Array.from({ length: 60 }, (_, i) => oid(100000 + i));
  const at = i => new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 5) * 3600000);
  const registered = Object.values(mongoose.models);
  // Every schema index is installed only in this isolated replica set. No sync/drop.
  for (const model of registered) {
    await model.createCollection();
    // User declares email/mobile twice (inline unique and non-unique explicit).
    // Preserve the stronger existing unique definition rather than sync/drop.
    const declared = new Map();
    for (const [key, options] of model.schema.indexes()) {
      const signature = JSON.stringify(key), prior = declared.get(signature);
      if (!prior || options.unique) declared.set(signature, [key, options]);
    }
    for (const [key, options] of declared.values()) await model.collection.createIndex(key, options);
  }
  const inventory = [];
  for (const model of registered) inventory.push({ model: model.modelName, collection: model.collection.name, fields: Object.keys(model.schema.paths), indexes: (await model.collection.indexes()).map(({ name, key, unique, sparse, partialFilterExpression, expireAfterSeconds }) => ({ name, key, unique, sparse, partialFilterExpression, expireAfterSeconds })) });
  const beforeIndexes = Object.fromEntries(inventory.map(row => [row.collection, row.indexes]));
  const seeders = {
    bookings: i => ({ company: owners[i % 60], vehicleId: oid(200000 + i % 300), bookingCode: `B-${i}`, status: i % 3 ? "confirmed" : "cancelled", fromDate: at(i), toDate: new Date(+at(i) + 86400000), isDeleted: false }),
    vehicles: i => ({ company: owners[i % 60], vehicleNumber: `VEH-${i}`, vehicleName: `Vehicle ${i}`, isDeleted: false, status: "available" }),
    handovers: i => ({ company: owners[i % 60], bookingId: oid(300000 + i), handoverStatus: "completed", isDeleted: false, vehicle: { vehicleId: oid(200000 + i % 300) }, trip: { pickupDateTime: at(i), dropDateTime: new Date(+at(i) + 86400000) } }),
    vehiclereturns: i => ({ company: owners[i % 60], handover: oid(400000 + i), vehicle: oid(200000 + i % 300) }),
    users: i => ({ businessName: `Business ${i % 60}`, email: `fixture${i}@invalid.test`, mobileNumber: String(9000000000 + i), fullName: `Employee ${i}`, accountStatus: "ACTIVE", role: "FIELD_EXECUTIVE", deletedAt: null }),
    customers: i => ({ mobileNumber: String(8000000000 + i), customerName: `Customer ${i}`, status: "active" }),
    memberships: i => ({ customerId: oid(500000 + i), membershipId: `MEM-${i}`, expiresAt: new Date(+at(i) + 365 * 86400000), totalSaved: i % 100, payment: { amount: 1999, status: "completed" } }),
    expenses: i => ({ requestedBy: owners[i % 60], requestedByName: `Employee ${i % 60}`, refNo: `EXP-${i}`, amount: 100 + i % 500, approvedAmount: 90 + i % 500, transferredAmount: 80 + i % 500, status: ["requested", "approved", "transferred", "rejected"][i % 4], mainCategory: "others", source: "request" }),
    expensecategories: i => ({ key: `key${i}`, mainCategory: "others", labelNormalized: `category${i}`, label: `Category ${i}`, createdBy: owners[i % 60] }),
    wallets: i => ({ user: oid(600000 + i), balance: i % 1000 }),
    wallettransactions: i => ({ user: owners[i % 60], type: "topup", amount: 50, balanceAfter: i, refNo: `WAL-${i}` }),
    paymenthistories: i => ({ bookingId: owners[i % 60], company: owners[i % 60], amount: 100, paymentMethod: "cash", isCollected: false, type: "booking" }),
    servicetasks: i => ({ company: owners[i % 60], booking: oid(700000 + i), type: "pickup", status: "assigned", scheduledAt: at(i), assignedTo: owners[i % 60] }),
    extend_booking: i => ({ bookingId: owners[i % 60], customerId: oid(500000 + i), status: "pending" }),
    apiactivitylogs: i => ({ action: "updated", actorRole: "ADMIN", summary: `Fixture ${i}`, changes: [] }),
    rbacauditlogs: i => ({ targetType: "user", targetUser: owners[i % 60], businessName: `Business ${i % 60}`, action: "user.created" }),
    customer_activity: i => ({ customerId: owners[i % 60], action: "view_vehicle" }),
  };
  for (const [collection, make] of Object.entries(seeders)) {
    assert.ok(inventory.some(row => row.collection === collection), `${collection} must be an actual registered collection`);
    await db.collection(collection).insertMany(Array.from({ length: N }, (_, i) => ({ _id: oid(1000000 + i), createdAt: at(i), updatedAt: at(i), ...make(i) })));
  }
  const specs = [
    ["activity-default-page", "apiactivitylogs", {}, { createdAt: -1, _id: -1 }, 25],
    ["customer-exact-mobile", "customers", { mobileNumber: "8000005999" }, null, 2],
    ["app-users-page", "customers", {}, { createdAt: -1, _id: -1 }, 20],
    ["company-employees", "users", { businessName: "Business 59" }, null, 0],
    ["ownership-audit-history", "rbacauditlogs", { targetType: "user", targetUser: { $in: owners.slice(58) } }, null, 0],
    ["booking-availability", "bookings", { company: owners[59], vehicleId: oid(200299), status: "confirmed", fromDate: { $lt: at(N) }, toDate: { $gt: at(5000) } }, null, 20],
    ["vehicle-company-registration", "vehicles", { company: owners[59], vehicleNumber: "VEH-5999" }, null, 20],
    ["handover-company", "handovers", { company: owners[59], isDeleted: { $ne: true } }, { createdAt: -1, _id: -1 }, 20],
    ["return-handover-lookup", "vehiclereturns", { handover: oid(405999), company: owners[59] }, null, 1],
    ["membership-customer", "memberships", { customerId: oid(505999) }, null, 1],
    ["personal-expense-page", "expenses", { requestedBy: owners[59] }, { createdAt: -1, _id: -1 }, 20],
    ["expense-categories", "expensecategories", { createdBy: owners[59] }, { label: 1 }, 0],
    ["staff-wallet", "wallets", { user: oid(605999) }, null, 1],
    ["wallet-transactions", "wallettransactions", { user: owners[59] }, { createdAt: -1, _id: -1 }, 21],
    ["booking-payment-history", "paymenthistories", { bookingId: owners[59] }, { createdAt: -1 }, 0],
    ["service-task-active-page", "servicetasks", { company: owners[59], status: { $in: ["pending", "assigned", "on_the_way", "reached"] } }, { scheduledAt: 1, _id: 1 }, 20],
    ["extension-booking", "extend_booking", { bookingId: owners[59] }, null, 20],
    ["customer-activity", "customer_activity", { customerId: owners[59] }, { createdAt: -1 }, 20],
  ];
  const read = ([, collection, filter, sort, limit]) => {
    let cursor = db.collection(collection).find(filter, { maxTimeMS: 10000 });
    if (sort) cursor = cursor.sort(sort); if (limit) cursor = cursor.limit(limit); return cursor;
  };
  const baseline = new Map(), measurements = [];
  for (const spec of specs) {
    const rows = await read(spec).toArray(); baseline.set(spec[0], rows.map(row => String(row._id)));
    measurements.push({ query: spec[0], collection: spec[1], before: explainSummary(await read(spec).explain("executionStats")) });
  }
  const totals = () => db.collection("expenses").aggregate([{ $match: { requestedBy: { $in: owners.slice(58) } } }, { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" }, approved: { $sum: "$approvedAmount" }, transferred: { $sum: "$transferredAmount" } } }, { $sort: { _id: 1 } }]).toArray();
  const beforeTotals = await totals();
  const plan = planReadIndexes(beforeIndexes);
  for (const index of READ_PERFORMANCE_INDEXES) {
    if (plan.find(row => row.name === index.name).action === "create") await db.collection(index.collection).createIndex(index.key, { name: index.name });
  }
  for (const [i, spec] of specs.entries()) {
    const after = explainSummary(await read(spec).explain("executionStats")); measurements[i].after = after;
    const ids = (await read(spec).toArray()).map(row => String(row._id));
    assert.deepEqual(spec[3] ? ids : ids.sort(), spec[3] ? baseline.get(spec[0]) : baseline.get(spec[0]).sort(), spec[0]);
    if (i < 5) { assert.equal(after.collectionScan, false, spec[0]); assert.equal(after.blockingSort, false, spec[0]); assert.ok(after.documentsExamined < measurements[i].before.documentsExamined / 5, spec[0]); }
  }
  assert.deepEqual(await totals(), beforeTotals);
  const aggregatePlan = await db.collection("expenses").aggregate([{ $match: { requestedBy: owners[59] } }, { $group: { _id: "$status", amount: { $sum: "$amount" }, count: { $sum: 1 } } }], { maxTimeMS: 10000 }).explain("executionStats");
  for (const [collection, indexes] of Object.entries(beforeIndexes)) {
    const current = await db.collection(collection).indexes();
    for (const original of indexes) assert.ok(current.some(index => index.name === original.name && JSON.stringify(index.key) === JSON.stringify(original.key) && index.unique === original.unique && index.expireAfterSeconds === original.expireAfterSeconds), `${collection}:${original.name}`);
  }
  const output = { capturedAt: new Date().toISOString(), environment: "isolated MongoMemoryReplSet; 6000 synthetic documents per measured collection; all pre-existing schema indexes installed; no live DB writes", mongoVersion: (await db.admin().command({ buildInfo: 1 })).version, inventory, candidatePlan: plan, measurements, expenseSummary: explainSummary(aggregatePlan), exactExpenseTotalsEqual: true };
  if (process.env.PERF_DB_OUT) fs.writeFileSync(process.env.PERF_DB_OUT, JSON.stringify(output, null, 2));
  t.diagnostic(JSON.stringify({ measurements, exactExpenseTotalsEqual: true }));
});

test("deployment plan skips existing prefix indexes and rejects unsafe equivalence", () => {
  const index = READ_PERFORMANCE_INDEXES[0];
  const forIndex = entries => planReadIndexes({ [index.collection]: entries }).find(row => row.name === index.name);
  assert.equal(forIndex([{ name: "existing", key: { ...index.key, action: 1 }, unique: true }]).action, "covered");
  assert.equal(forIndex([{ name: "reverse", key: { createdAt: 1, _id: 1 } }]).action, "covered");
  for (const options of [{ partialFilterExpression: { action: "updated" } }, { sparse: true }, { hidden: true }, { collation: { locale: "en" } }]) assert.equal(forIndex([{ name: "existing", key: index.key, ...options }]).action, "create");
  assert.equal(forIndex([{ name: index.name, key: { other: 1 } }]).action, "name_conflict");
});
