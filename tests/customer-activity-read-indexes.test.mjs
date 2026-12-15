import { test } from "node:test";
import assert from "node:assert/strict";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient, ObjectId } from "mongodb";
import { READ_PERFORMANCE_INDEXES } from "../src/config/readPerformanceIndexes.js";
import { explainSummary } from "../scripts/lib/explainSummary.mjs";

test("activity identity branches and date analytics retain results and existing constraints", async t => {
  const server = await MongoMemoryServer.create();
  const client = new MongoClient(server.getUri("activity_indexes"), { maxPoolSize: 2 });
  t.after(async () => { await client.close(); await server.stop(); });
  await client.connect();
  const collection = client.db().collection("customer_activity"), oid = () => new ObjectId();
  const customers = Array.from({ length: 30 }, oid);
  const rows = Array.from({ length: 900 }, (_, i) => ({ _id: oid(), customerId: i % 2 ? customers[i % 30] : null,
    mobileNumber: String(9000000000 + i % 30), action: i % 5 ? "view_car" : "sent_message", createdAt: new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 30))), details: { carName: `Car ${i % 7}` } }));
  delete rows[898].customerId;
  await collection.insertMany(rows);
  await collection.createIndex({ marker: 1 }, { name: "external_unique", unique: true, partialFilterExpression: { marker: { $type: "string" } } });
  await collection.createIndex({ expiresAt: 1 }, { name: "external_ttl", expireAfterSeconds: 3600 });
  const beforeIndexes = await collection.indexes();
  const specs = [
    { filter: { customerId: customers[29], action: { $not: /^sent_/ } }, sort: { createdAt: -1, _id: -1 }, limit: 10 },
    { filter: { $or: [{ customerId: customers[29] }, { customerId: null, mobileNumber: { $in: ["9000000028"] } }], action: { $not: /^sent_/ } }, sort: { createdAt: -1, _id: -1 }, limit: 15 },
    { filter: { action: "view_car", createdAt: { $gte: new Date("2026-01-28"), $lt: new Date("2026-01-30") } }, sort: { createdAt: -1 }, limit: 0 },
  ];
  const read = spec => collection.find(spec.filter, { maxTimeMS: 3000 }).sort(spec.sort).limit(spec.limit);
  const ids = rows => rows.map(row => String(row._id));
  const baseline = [], plans = [];
  for (const spec of specs) { baseline.push(ids(await read(spec).toArray())); plans.push(explainSummary(await read(spec).explain("executionStats"))); }
  for (const index of READ_PERFORMANCE_INDEXES.filter(row => row.collection === "customer_activity")) await collection.createIndex(index.key, { name: index.name });
  for (const [i, spec] of specs.entries()) {
    const actual = ids(await read(spec).toArray());
    assert.deepEqual(i === 2 ? actual.sort() : actual, i === 2 ? baseline[i].sort() : baseline[i]);
    const after = explainSummary(await read(spec).explain("executionStats"));
    t.diagnostic(JSON.stringify({ activityQuery: i, before: plans[i], after }));
    assert.equal(after.collectionScan, false, `activity query ${i}: collection scan`);
    assert.equal(after.blockingSort, false, `activity query ${i}: blocking sort`);
    assert.ok(after.documentsExamined < plans[i].documentsExamined / 3);
  }
  const afterIndexes = await collection.indexes();
  for (const original of beforeIndexes) assert.deepEqual(afterIndexes.find(row => row.name === original.name), original);
});
