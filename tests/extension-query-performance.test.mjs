import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestApp } from "./helpers/harness.mjs";
import { buildExtensionListPipeline } from "../src/services/extensionRequest.service.js";
import { explainSummary } from "../scripts/lib/explainSummary.mjs";

test("extension enrichment follows pagination with exact tenant/filter/count parity", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const db = ctx.mongoose.connection.db, oid = () => new ctx.mongoose.Types.ObjectId();
  const companies = [oid(), oid()], processor = oid(), vehicle = oid();
  await db.collection("vehicles").insertOne({ _id: vehicle, company: companies[0], vehicleName: "Fixture Car", category: "car" });
  await db.collection("users").insertOne({ _id: processor, fullName: "Fixture Processor", businessName: "Fixture" });
  const rows = Array.from({ length: 300 }, (_, i) => ({ _id: oid(), bookingId: oid(), handoverId: oid(), vehicleId: vehicle, processedBy: processor, customerId: oid(), status: ["pending", "approved", "accepted", "rejected", "declined"][i % 5], createdAt: new Date(Date.UTC(2026, 10, 1) + Math.floor(i / 3) * 3600000), newToDate: new Date(Date.UTC(2026, 11, 1) + i * 3600000), reason: "Fixture reason", additionalAmount: 499 }));
  // Orphans remain visible only to Super Admin. Booking ownership is always
  // checked before tenant counts; vehicle/processor ownership cannot grant it.
  const valid = rows.filter((_, i) => i % 10 !== 0);
  await db.collection("bookings").insertMany(valid.map((row, i) => ({ _id: row.bookingId, company: companies[i % 2], bookingCode: `FIX-${i}`, customerName: "Fixture Customer", handover: row.handoverId, vehicleId: vehicle })));
  await db.collection("handovers").insertMany(valid.map((row, i) => ({ _id: row.handoverId, bookingId: row.bookingId, company: companies[i % 2], customer: { fullName: "Fixture Handover" }, vehicle: { vehicleId: vehicle, vehicleName: "Fixture Car" } })));
  await db.collection("extend_booking").insertMany(rows);
  const f = { status: "pending", sort: "newest", category: "all", page: 1, limit: 10, search: "", start: null, end: null };
  const scope = { records: { company: { $in: [companies[0]] } }, users: { businessName: "Fixture" } };
  const make = (filters, admin, eager) => buildExtensionListPipeline(filters, admin ? { records: {}, users: {} } : scope, admin, { eagerRelationships: eager });
  const samples = [];
  for (const admin of [false, true]) for (const options of [{}, { page: 2 }, { status: "all", sort: "oldest" }, { status: "approved", sort: "requestedReturn" }, { category: "car", status: "all" }, { search: "Fixture Processor", status: "all" }, { search: "Handover", status: "all" }, { start: new Date("2026-11-02"), end: new Date("2026-11-03"), status: "all" }]) {
    const filters = { ...f, ...options };
    const beforePipeline = make(filters, admin, true), afterPipeline = make(filters, admin, false);
    const before = await db.collection("extend_booking").aggregate(beforePipeline, { maxTimeMS: 20000 }).toArray();
    const after = await db.collection("extend_booking").aggregate(afterPipeline, { maxTimeMS: 20000 }).toArray();
    assert.deepEqual(after, before, `${admin}:${JSON.stringify(options)}`);
    if (!admin && !Object.keys(options).length) {
      const beforePlan = explainSummary(await db.collection("extend_booking").aggregate(beforePipeline, { maxTimeMS: 20000 }).explain("executionStats"));
      const afterPlan = explainSummary(await db.collection("extend_booking").aggregate(afterPipeline, { maxTimeMS: 20000 }).explain("executionStats"));
      for (const collection of ["handovers", "vehicles", "users"]) {
        assert.equal(afterPlan.lookups.find(lookup => lookup.collection === collection).nReturned, 10);
        assert.equal(beforePlan.lookups.find(lookup => lookup.collection === collection).nReturned, 135);
      }
      for (let i = 0; i < 5; i++) {
        const start = performance.now(); await db.collection("extend_booking").aggregate(beforePipeline).toArray(); const middle = performance.now();
        await db.collection("extend_booking").aggregate(afterPipeline).toArray(); samples.push({ beforeMillis: middle - start, afterMillis: performance.now() - middle });
      }
      const out = { environment: "isolated 300-request fixture, two tenants, 30 orphan bookings, 10-row page; no new indexes", beforePlan, afterPlan, samples, parityCases: 16 };
      if (process.env.PERF_EXTENSION_OUT) fs.writeFileSync(process.env.PERF_EXTENSION_OUT, JSON.stringify(out, null, 2));
      t.diagnostic(JSON.stringify(out));
    }
  }
});
