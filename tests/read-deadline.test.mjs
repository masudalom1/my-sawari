import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import express from "express";
import { createReadDeadline, jsonReadBudget } from "../src/middlewares/readDeadline.middleware.js";
import { readAbort } from "../src/utils/readAbort.js";
import ReadTimeoutError from "../src/utils/ReadTimeoutError.js";
import errorHandler from "../src/middlewares/error.middleware.js";
import { createReadLimiter } from "../src/realtime/readLimiter.js";

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function listen(t, app) {
  const server = await new Promise(resolve => { const value = app.listen(0, "127.0.0.1", () => resolve(value)); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test("JSON read budgets exclude writes and binary streams and retain larger report budgets", t => {
  const previous = [process.env.API_READ_TIMEOUT_MS, process.env.API_REPORT_READ_TIMEOUT_MS];
  t.after(() => { for (const [index, key] of ["API_READ_TIMEOUT_MS", "API_REPORT_READ_TIMEOUT_MS"].entries()) previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]; });
  process.env.API_READ_TIMEOUT_MS = "2500"; process.env.API_REPORT_READ_TIMEOUT_MS = "120000";
  const read = path => jsonReadBudget({ method: "GET", originalUrl: `/api/v1${path}` });
  assert.equal(read("/dashboard/stats"), 2500);
  for (const path of ["/dashboard/payments/import", "/dashboard/payments/booking", "/dashboard/revenue/report", "/memberships/export"]) assert.equal(read(path), 120000);
  assert.equal(read("/expenses/id/attachments/receipt"), null);
  assert.equal(read("/qr/qr-codes/code/card"), null);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) assert.equal(jsonReadBudget({ method, originalUrl: "/api/v1/payments" }), null);
  process.env.API_READ_TIMEOUT_MS = "-1"; assert.equal(read("/dashboard/stats"), 60000);
  process.env.API_READ_TIMEOUT_MS = "99999999999"; assert.equal(read("/dashboard/stats"), 60000);
});

test("expired JSON reads return one accurate 504, abort their source and never turn late work into success", async t => {
  const app = express(), expired = deferred(), late = deferred(), log = [];
  t.mock.method(console, "error", (...args) => log.push(args));
  app.use(createReadDeadline({ budget: () => 30 }));
  let signal, lateWrite;
  app.get("/slow", async (_req, res) => {
    const read = readAbort(res); signal = read.signal;
    signal.addEventListener("abort", () => expired.resolve(), { once: true });
    await late.promise;
    // Simulate a library that cannot cancel. Its late response must not
    // replace the already-sent timeout or crash with headers-already-sent.
    lateWrite = res.status(200).json({ success: true, incomplete: true });
    read.release();
  });
  app.use(errorHandler);
  const base = await listen(t, app), response = await fetch(`${base}/slow`);
  assert.equal(response.status, 504);
  const body = await response.json();
  assert.equal(body.success, false); assert.match(body.message, /timed out/);
  assert.equal(body.stack, null);
  await expired.promise; assert.ok(signal.aborted); assert.ok(signal.reason instanceof ReadTimeoutError);
  late.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.ok(lateWrite); assert.equal(log.length, 1);
  assert.equal(log[0][1].code, "READ_TIMEOUT");
});

test("completed reads clean up without abort; POST financial work has no read timeout", async t => {
  const app = express(); let readSignal, writes = 0;
  app.use(createReadDeadline({ budget: () => 10 }));
  app.get("/quick", (_req, res) => { readSignal = readAbort(res).signal; res.json({ success: true }); });
  app.post("/payment", async (_req, res) => { assert.equal(res.locals.readSignal, undefined); writes++; await new Promise(resolve => setTimeout(resolve, 30)); res.json({ success: true }); });
  const base = await listen(t, app);
  assert.equal((await fetch(`${base}/quick`)).status, 200);
  await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(readSignal.aborted, false);
  assert.equal((await fetch(`${base}/payment`, { method: "POST" })).status, 200);
  assert.equal(writes, 1);
});

test("a disconnected read aborts its source and removes lifetime listeners", async t => {
  const app = express(), started = deferred(), aborted = deferred(); let serverResponse;
  app.use(createReadDeadline({ budget: () => 1000 }));
  app.get("/cancel", (_req, res) => { serverResponse = res; readAbort(res).signal.addEventListener("abort", () => aborted.resolve(), { once: true }); started.resolve(); });
  const base = await listen(t, app), request = http.get(`${base}/cancel`);
  request.on("error", () => {});
  await started.promise; request.destroy(); await aborted.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(serverResponse.listenerCount("close"), 0);
});

test("binary streaming responses retain their own lifetime even with generated route filenames", async t => {
  const app = express(); let signal;
  app.use(createReadDeadline({ budget: () => 10 }));
  app.get("/generated-file.png", async (_req, res) => { signal = readAbort(res).signal; res.type("image/png"); res.write("first"); await new Promise(resolve => setTimeout(resolve, 30)); res.end("last"); });
  app.use(errorHandler);
  const response = await fetch(`${await listen(t, app)}/generated-file.png`);
  assert.equal(response.status, 200); assert.equal(await response.text(), "firstlast"); assert.equal(signal.aborted, false);
});

test("read errors distinguish execution timeout and unavailable capacity without changing financial-write failures", t => {
  t.mock.method(console, "error", () => {});
  const run = (method, error) => { const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; errorHandler(error, { method, originalUrl: "/private?secret=fixture" }, res, () => assert.fail("must produce JSON")); return res; };
  const timeout = Object.assign(new Error("private-driver-query"), { code: 50 });
  const result = run("GET", timeout);
  assert.equal(result.statusCode, 504); assert.equal(result.body.stack, null); assert.ok(!JSON.stringify(result.body).includes("private-driver-query"));
  assert.equal(run("POST", timeout).statusCode, 500);
  const busy = Object.assign(new Error("private-connection"), { name: "MongoWaitQueueTimeoutError" });
  assert.equal(run("GET", busy).statusCode, 503);
  assert.equal(run("POST", busy).statusCode, 500);
  const legacy = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
  errorHandler(new Error("private driver detail"), { method: "GET", originalUrl: "/dashboard/stats", readErrorLabel: "Failed to fetch dashboard stats" }, legacy, () => assert.fail("must produce JSON"));
  assert.deepEqual(legacy.body, { success: false, message: "Failed to fetch dashboard stats", error: "Internal Server Error", stack: null });
  const partial = new EventEmitter(); partial.headersSent = true;
  errorHandler(timeout, { method: "GET", originalUrl: "/partial" }, partial, error => assert.equal(error, timeout));
});

test("generated binary downloads still abort on disconnect after opting out of the JSON deadline", async t => {
  const app = express(), received = deferred(), aborted = deferred();
  app.use(createReadDeadline({ budget: () => 10 }));
  app.get("/generated", (_req, res) => { readAbort(res).signal.addEventListener("abort", () => aborted.resolve(), { once: true }); res.type("image/png"); res.write("first"); });
  const request = http.get(`${await listen(t, app)}/generated`, response => response.once("data", () => received.resolve()));
  request.on("error", () => {});
  await received.promise; await new Promise(resolve => setTimeout(resolve, 20));
  request.destroy(); await aborted.promise;
});

test("canceled queued reports never execute and do not leak read capacity", async () => {
  const limiter = createReadLimiter({ maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 1000 });
  const gate = deferred(), entered = deferred(), controller = new AbortController();
  const first = limiter.run(async () => { entered.resolve(); await gate.promise; return "first"; }); await entered.promise;
  const queued = limiter.run(() => assert.fail("canceled source cannot execute"), { signal: controller.signal });
  const check = assert.rejects(queued, error => error === controller.signal.reason);
  controller.abort(); await check;
  assert.equal(limiter.stats().queued, 0);
  gate.resolve(); assert.equal(await first, "first");
  assert.equal(await limiter.run(() => "available"), "available"); assert.equal(limiter.stats().active, 0);
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(limiter.run(() => assert.fail("must not execute"), { signal: stopped.signal }));
  assert.equal(limiter.stats().active, 0);
});
