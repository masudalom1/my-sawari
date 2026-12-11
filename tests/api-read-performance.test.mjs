import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import ApiActivityLog from "../src/models/apiActivityLog.model.js";

test("compact activity pages preserve complete search/count/order and load authorized changes separately", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const admin = await createUserAndLogin(ctx.base), staff = await createUserAndLogin(ctx.base, { role: "BOOKING_EXECUTIVE" });
  const api = client(ctx.base, admin.token), staffApi = client(ctx.base, staff.token);
  const logs = Array.from({ length: 63 }, (_, index) => ({
    _id: new ctx.mongoose.Types.ObjectId(), createdAt: new Date("2026-11-01T12:00:00Z"),
    actorName: `Fixture ${index}`, actorRole: "SUPER_ADMIN", action: "updated", entityType: "booking",
    entityId: `fixture-${index}`, statusCode: 200, outcome: "success", method: "PATCH", path: "/fixture", summary: "Updated fixture",
    changes: Array.from({ length: 4 }, (_, field) => ({ field: `Field ${field}`, oldValue: `before-${index}-${randomBytes(200).toString("hex")}`, newValue: `after-${index}-${randomBytes(200).toString("hex")}` })),
    requestSnapshot: "unused fixture ".repeat(100), internalMetadata: { unused: true },
  }));
  await ApiActivityLog.collection.insertMany(logs);
  const original = await api("GET", "/activity-logs?limit=25");
  const compact = await api("GET", "/activity-logs?limit=25&view=summary");
  assert.equal(compact.status, 200);
  assert.deepEqual(compact.json.pagination, original.json.pagination);
  assert.deepEqual(compact.json.data.map(row => row._id), original.json.data.map(row => row._id));
  assert.equal(compact.json.pagination.total, 63);
  assert.equal(compact.json.data.length, 25);
  for (const row of compact.json.data) {
    assert.equal(row.changeCount, 4);
    assert.equal("changes" in row, false); assert.equal("requestSnapshot" in row, false);
    assert.equal("internalMetadata" in row, false);
  }
  // Legacy contract retains its fields, including changes; no mobile rename/removal.
  assert.ok(original.json.data[0].changes.length);
  assert.ok(original.json.data[0].requestSnapshot);
  const second = await api("GET", "/activity-logs?limit=25&page=2&view=summary");
  assert.equal(second.json.pagination.total, 63);
  assert.equal(new Set([...compact.json.data, ...second.json.data].map(row => row._id)).size, 50);
  const searched = await api("GET", "/activity-logs?view=summary&search=before-62-&limit=1");
  assert.equal(searched.json.pagination.total, 1);
  assert.equal(searched.json.data[0]._id, String(logs[62]._id));
  const id = compact.json.data[0]._id;
  const detail = await api("GET", `/activity-logs/${id}/changes`);
  assert.deepEqual(detail.json.data.changes, original.json.data[0].changes);
  assert.deepEqual(Object.keys(detail.json.data).sort(), ["_id", "changes"]);
  assert.equal(detail.headers.get("cache-control"), "private, no-store");
  assert.equal((await client(ctx.base)("GET", `/activity-logs/${id}/changes`)).status, 401);
  assert.equal((await staffApi("GET", `/activity-logs/${id}/changes`)).status, 403);
  assert.equal((await staffApi("GET", "/activity-logs?view=summary")).status, 403);
  assert.equal((await api("GET", "/activity-logs/not-an-id/changes")).status, 400);
  assert.equal((await api("GET", `/activity-logs/${new ctx.mongoose.Types.ObjectId()}/changes`)).status, 404);
  const legacyView = await api("GET", "/activity-logs?view=mobile&limit=25");
  assert.equal(legacyView.status, 200);
  assert.deepEqual(legacyView.json.data, original.json.data);
  assert.match(original.headers.get("content-encoding") || "", /gzip|br|deflate/);

  const samples = { legacy: [], compact: [] };
  for (let i = 0; i < 10; i++) for (const [mode, suffix] of [["legacy", ""], ["compact", "&view=summary"]]) {
    const start = performance.now();
    assert.equal((await api("GET", `/activity-logs?limit=25${suffix}`)).status, 200);
    samples[mode].push(performance.now() - start);
  }
  const bytes = body => ({ jsonBytes: Buffer.byteLength(JSON.stringify(body)), gzipBytes: gzipSync(JSON.stringify(body)).length });
  const result = { fixture: "isolated replica set, 63 synthetic logs, 25-row page, unchanged database indexes; alternating 10 samples per response mode", legacy: { ...bytes(original.json), totalMilliseconds: samples.legacy }, compact: { ...bytes(compact.json), totalMilliseconds: samples.compact }, caveat: "Synthetic fixture payload/timing only. No deployed API latency or bandwidth claim." };
  assert.ok(result.compact.jsonBytes < result.legacy.jsonBytes / 10);
  if (process.env.PERF_READ_OUT) fs.writeFileSync(process.env.PERF_READ_OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  assert.equal(await ApiActivityLog.countDocuments({}), 63);
});

test("CORS caches verified preflight policy and retains origin, credential and auth boundaries", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const valid = await fetch(`${ctx.base}/activity-logs`, { method: "OPTIONS", headers: { Origin: "http://localhost:3000", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization,content-type" } });
  assert.equal(valid.status, 204);
  assert.equal(valid.headers.get("access-control-allow-origin"), "http://localhost:3000");
  assert.equal(valid.headers.get("access-control-allow-credentials"), "true");
  assert.equal(valid.headers.get("access-control-max-age"), "7200");
  const denied = await fetch(`${ctx.base}/activity-logs`, { method: "OPTIONS", headers: { Origin: "https://untrusted.invalid", "Access-Control-Request-Method": "GET" } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
  assert.equal((await client(ctx.base)("GET", "/activity-logs?view=summary")).status, 401);
});
