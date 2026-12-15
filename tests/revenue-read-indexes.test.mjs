import { test } from "node:test";
import assert from "node:assert/strict";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { READ_PERFORMANCE_INDEXES, planReadIndexes } from "../src/config/readPerformanceIndexes.js";
import { explainSummary } from "../scripts/lib/explainSummary.mjs";

test("planned revenue indexes narrow scoped reads without changing results", async t => {
  const server = await MongoMemoryServer.create();
  // Explicit isolated URI; no dotenv, application config or external DB.
  const connection = new mongoose.mongo.MongoClient(server.getUri("revenue_indexes"));
  await connection.connect();
  t.after(async () => { await connection.close(); await server.stop(); });
  const db = connection.db(), oid = n => new mongoose.Types.ObjectId(n.toString(16).padStart(24, "0"));
  const owners = Array.from({ length: 20 }, (_, i) => oid(i + 1));
  const rows = Array.from({ length: 600 }, (_, i) => ({ _id: oid(1000 + i), company: owners[i % 20],
    bookingId: oid(100 + i % 40), createdAt: new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 20))), isDeleted: false }));
  await db.collection("paymenthistories").insertMany(rows);
  await db.collection("handovers").insertMany(rows);
  const specs = [
    ["paymenthistories", { company: { $in: [owners[19]] }, createdAt: { $gte: new Date("2026-01-25"), $lt: new Date("2026-02-01") } }, { createdAt: 1 }],
    ["paymenthistories", { company: { $in: [owners[19]] }, bookingId: { $in: [oid(119)] } }, { createdAt: 1 }],
    ["handovers", { company: { $in: [owners[19]] }, bookingId: { $in: [oid(119)] }, isDeleted: false }, { createdAt: -1 }],
  ];
  const read = ([collection, filter, sort]) => db.collection(collection).find(filter).sort(sort);
  const before = [], expected = [];
  for (const spec of specs) {
    expected.push((await read(spec).toArray()).map(row => String(row._id)));
    before.push(explainSummary(await read(spec).explain("executionStats")));
  }
  for (const index of READ_PERFORMANCE_INDEXES.filter(index => ["paymenthistories", "handovers"].includes(index.collection)))
    await db.collection(index.collection).createIndex(index.key, { name: index.name });
  const measurements = [];
  for (let i = 0; i < specs.length; i++) {
    assert.deepEqual((await read(specs[i]).toArray()).map(row => String(row._id)), expected[i]);
    const after = explainSummary(await read(specs[i]).explain("executionStats"));
    assert.equal(after.collectionScan, false);
    assert.ok(after.documentsExamined < before[i].documentsExamined);
    assert.ok(after.indexes.some(index => index.startsWith("read_revenue_")));
    measurements.push({ collection: specs[i][0], before: before[i].documentsExamined, after: after.documentsExamined });
  }
  const inventory = {};
  for (const name of ["paymenthistories", "handovers"]) inventory[name] = await db.collection(name).indexes();
  assert.ok(planReadIndexes(inventory).filter(row => ["paymenthistories", "handovers"].includes(row.collection)).every(row => row.action === "covered"));
  t.diagnostic(JSON.stringify(measurements));
});
