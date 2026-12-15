import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";
import helmet from "helmet";
import { createLifecycle, createGracefulShutdown, shutdownTimeoutMs } from "../src/utils/serverLifecycle.js";
import { createAvailabilityRouter } from "../src/middlewares/availability.middleware.js";

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
async function listen(handler, t) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test("health checks reveal only availability, bypass business middleware and never require Redis", async t => {
  let connected = false, businessCalls = 0;
  const state = createLifecycle(), app = express();
  app.use(helmet());
  app.use(createAvailabilityRouter({ state, databaseConnected: () => connected }));
  app.use((_req, res) => { businessCalls++; res.status(401).json({ success: false }); });
  const { base } = await listen(app, t);
  let response = await fetch(`${base}/health/live`);
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { status: "ok" });
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  response = await fetch(`${base}/health/ready`);
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { status: "unavailable" });
  connected = true;
  response = await fetch(`${base}/health/ready`);
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { status: "ready" });
  response = await fetch(`${base}/health/ready`, { method: "HEAD" });
  assert.equal(response.status, 200); assert.equal(await response.text(), "");
  assert.equal(businessCalls, 0);
  assert.equal((await fetch(`${base}/api/v1/private`)).status, 401);
  assert.equal(businessCalls, 1, "normal authorization is still reached");
  connected = false;
  assert.equal((await fetch(`${base}/health/ready`)).status, 503);
});

test("draining immediately fails readiness and rejects new writes before body parsing or business actions", async t => {
  const state = createLifecycle(), app = express(); let writes = 0;
  app.use(createAvailabilityRouter({ state, databaseConnected: () => true }));
  app.use(express.json({ limit: "1kb" }));
  app.post("/write", (_req, res) => { writes++; res.json({ success: true }); });
  const { base } = await listen(app, t);
  assert.equal((await fetch(`${base}/write`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 200);
  state.beginDraining();
  assert.equal((await fetch(`${base}/health/ready`)).status, 503);
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  const response = await fetch(`${base}/write`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "malformed JSON" });
  assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "1");
  assert.equal(response.headers.get("connection"), "close");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { success: false, message: "Service is restarting. Please retry shortly." });
  assert.equal(writes, 1);
});

test("SIGTERM drains an admitted HTTP request before closing realtime, cache and MongoDB exactly once", async t => {
  const release = deferred(), admitted = deferred(), events = [], exits = [], state = createLifecycle();
  const { server, base } = await listen(async (_req, res) => {
    admitted.resolve(); await release.promise; events.push("write finished"); res.end("committed");
  }, t);
  t.after(() => release.resolve());
  const pending = fetch(`${base}/write`); await admitted.promise;
  const shutdown = createGracefulShutdown({ server, state,
    disconnectClients: () => events.push("socket disconnect"), stopRealtime: async () => events.push("realtime close"),
    closeCache: async () => events.push("cache close"), closeDatabase: async () => events.push("database close"),
    logger: { log() {}, error() {} }, exit: code => exits.push(code) });
  const stopping = shutdown("SIGTERM"); assert.equal(shutdown("SIGINT"), stopping);
  assert.equal(state.isDraining(), true); assert.equal(server.listening, false);
  await turn(); assert.deepEqual(events, ["socket disconnect"]);
  release.resolve(); const response = await pending; assert.equal(await response.text(), "committed");
  await stopping;
  assert.deepEqual(events, ["socket disconnect", "write finished", "realtime close", "cache close", "database close"]);
  assert.deepEqual(exits, [0]);
});

test("cleanup failure still releases the remaining resources and exits nonzero without logging connection details", async () => {
  const events = [], errors = [], exits = [];
  const shutdown = createGracefulShutdown({
    server: { close: callback => callback(), closeIdleConnections() {} },
    state: createLifecycle(), disconnectClients() {},
    stopRealtime: async () => { throw Error("fixture-private-connection-detail"); },
    closeCache: async () => { events.push("cache"); }, closeDatabase: async () => { events.push("database"); },
    logger: { log() {}, error: message => errors.push(message) }, exit: code => exits.push(code),
  });
  await shutdown("SIGTERM"); assert.deepEqual(events, ["cache", "database"]); assert.deepEqual(exits, [1]);
  assert.match(errors.join(" "), /realtime cleanup failed/);
  assert.doesNotMatch(errors.join(" "), /fixture-private-connection-detail/);
});

test("the drain deadline is bounded and cannot emit a second exit after a late HTTP completion", async () => {
  let closeHttp, fireDeadline, cleared = false;
  const exits = [], state = createLifecycle();
  const shutdown = createGracefulShutdown({ state,
    server: { close: callback => { closeHttp = callback; }, closeIdleConnections() {} },
    disconnectClients() {}, stopRealtime: async () => {}, closeCache: async () => {}, closeDatabase: async () => {},
    setTimer: (callback, duration) => { assert.equal(duration, 25000); fireDeadline = callback; return { unref() {} }; },
    clearTimer: () => { cleared = true; }, logger: { log() {}, error() {} }, exit: code => exits.push(code) });
  const stopping = shutdown("SIGTERM"); fireDeadline(); assert.deepEqual(exits, [1]);
  closeHttp(); await stopping; assert.deepEqual(exits, [1]); assert.equal(cleared, true);
});

test("shutdown configuration stays inside documented platform bounds", () => {
  for (const value of [undefined, "", "NaN", "500", "300000", "25000.5"]) assert.equal(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: value }), 25000);
  assert.equal(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: "25000" }), 25000);
  assert.equal(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: "230000" }), 230000);
});
