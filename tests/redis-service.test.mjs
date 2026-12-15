import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { createServer } from "node:net";
import { redisConfig, redisReadRoot } from "../src/config/redis.js";
import { createRedisTransport } from "../src/services/redis.service.js";
import { createReadLimiter } from "../src/realtime/readLimiter.js";

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
function fixture(overrides = {}, timeouts = {}, loadGate) {
  let clock = 1000, warnings = 0;
  const clients = [], options = [], epochWrites = [], warningDetails = [], signals = [], information = [];
  class Client extends EventEmitter {
    isOpen = false; isReady = false;
    async connect() { this.isOpen = true; this.isReady = true; this.emit("ready"); }
    withCommandOptions(options) { assert.ok(options.abortSignal); signals.push(options.abortSignal); return this; }
    async hSet(...args) { epochWrites.push(args); }
    async eval() { return "OK"; }
    async set() { return "OK"; }
    async close() { this.graceful = true; this.isOpen = false; this.isReady = false; }
    destroy() { this.destroyed = true; this.isOpen = false; this.isReady = false; }
  }
  const config = { ...redisConfig({ REDIS_URL: "rediss://acl:fixture-password@localhost:6380", REDIS_ENABLED: "true" }),
    connectTimeoutMs: 100, commandTimeoutMs: 100, ...timeouts };
  const transport = createRedisTransport(config, "test-versions", { now: () => clock, random: () => 0,
    warn: details => { warnings++; warningDetails.push(details); }, info: event => information.push(event), loadClient: async () => {
      await loadGate?.promise;
      return { createClient: value => {
      options.push(value); const client = Object.assign(new Client(), overrides); clients.push(client); return client;
    } }; } });
  return { transport, clients, options, epochWrites, warningDetails, signals, information, advance: ms => { clock += ms; }, get warnings() { return warnings; } };
}

test("Redis is explicit opt-in, validates protocols and bounds configuration without leaking credentials", () => {
  assert.equal(redisConfig({ REDIS_URL: "redis://localhost" }).enabled, false);
  assert.equal(redisConfig({ REDIS_ENABLED: "true", REDIS_URL: "https://localhost" }).validUrl, false);
  assert.equal(redisConfig({ REDIS_ENABLED: "true", DASHBOARD_CACHE: "off" }).enabled, false);
  const config = redisConfig({ REDIS_ENABLED: "true", REDIS_URL: "rediss://user:fixture@localhost", REDIS_COMMAND_TIMEOUT_MS: "-1",
    REDIS_CONNECT_TIMEOUT_MS: "9999999", REDIS_SOURCE_CONCURRENCY: "0", REDIS_CACHE_VERSION: "unsafe:{tag}" });
  assert.equal(config.enabled, true); assert.equal(config.validUrl, true);
  assert.equal(config.commandTimeoutMs, 200); assert.equal(config.connectTimeoutMs, 10000); assert.equal(config.maxConcurrent, 8);
  assert.equal(redisConfig({ REDIS_CONNECT_TIMEOUT_MS: "10000" }).connectTimeoutMs, 10000);
  assert.equal(redisConfig({ REDIS_CONNECT_TIMEOUT_MS: "30000" }).connectTimeoutMs, 30000);
  assert.equal(redisConfig({ REDIS_CONNECT_TIMEOUT_MS: "30001" }).connectTimeoutMs, 10000);
  assert.notEqual(redisReadRoot(config.namespace, config.version), redisReadRoot(config.namespace, "v3"));
  assert.ok(!redisReadRoot(config.namespace, config.version).includes("fixture"));
});

test("the measured 411ms TLS handshake fits the connection budget independently of the 200ms command budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const defaults = redisConfig({});
  const ctx = fixture({ async connect() {
    this.isOpen = true;
    await new Promise(resolve => setTimeout(resolve, 411));
    this.isReady = true;
  } }, { connectTimeoutMs: defaults.connectTimeoutMs, commandTimeoutMs: defaults.commandTimeoutMs });
  t.after(() => ctx.transport.close());
  const pending = ctx.transport.eval("read", {});
  await turn();
  t.mock.timers.tick(300);
  assert.equal(ctx.transport.health().status, "connecting");
  assert.equal(ctx.transport.health().commands, 0);
  t.mock.timers.tick(111);
  assert.equal(await pending, "OK");
  assert.equal(ctx.options[0].socket.connectTimeout, 10000);
  assert.equal(defaults.commandTimeoutMs, 200);
  assert.equal(ctx.transport.health().lastFailure, null);
  assert.equal(ctx.warnings, 0);
});

test("a slow cold handshake shares one 10-second connection budget without using the command deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const defaults = redisConfig({});
  const ctx = fixture({ async connect() {
    this.isOpen = true;
    await new Promise(resolve => setTimeout(resolve, 9000));
    this.isReady = true; this.emit("ready");
  } }, { connectTimeoutMs: defaults.connectTimeoutMs, commandTimeoutMs: defaults.commandTimeoutMs });
  t.after(() => ctx.transport.close());
  const pending = Promise.all([ctx.transport.eval("first", {}), ctx.transport.set("key", "value"), ctx.transport.eval("second", {})]);
  await turn(); t.mock.timers.tick(8999);
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.transport.health().status, "connecting");
  assert.equal(ctx.transport.health().commands, 0); assert.equal(ctx.epochWrites.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, ["OK", "OK", "OK"]);
  assert.equal(ctx.options[0].socket.connectTimeout, 10000);
  assert.equal(ctx.transport.health().connections, 1); assert.equal(ctx.transport.health().timeouts, 0);
  assert.equal(ctx.epochWrites.length, 1);
});

test("one cold connection timeout cancels all waiters and retires the socket at 10 seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ctx = fixture({ connect() { this.isOpen = true; return new Promise(() => {}); } },
    { connectTimeoutMs: redisConfig({}).connectTimeoutMs, commandTimeoutMs: 200 });
  t.after(() => ctx.transport.close());
  let settled = false;
  const pending = Promise.allSettled([ctx.transport.eval("first", {}), ctx.transport.eval("second", {})]);
  pending.then(() => { settled = true; });
  await turn(); t.mock.timers.tick(9999); await turn();
  assert.equal(settled, false); assert.equal(ctx.clients.length, 1);
  t.mock.timers.tick(1);
  const results = await pending;
  assert.ok(results.every(result => result.status === "rejected" && result.reason.code === "REDIS_TIMEOUT"));
  assert.equal(ctx.clients[0].destroyed, true); assert.equal(ctx.clients[0].isOpen, false);
  assert.equal(ctx.transport.health().timeouts, 1); assert.equal(ctx.transport.health().commands, 0);
  assert.equal(ctx.transport.health().lastFailure.phase, "connect");
  assert.equal(ctx.transport.health().lastFailure.timeoutMs, 10000);
  assert.equal(ctx.transport.health().retryInMs, 5000);
  await assert.rejects(ctx.transport.eval("cooldown", {}), /temporarily unavailable/);
  assert.equal(ctx.clients.length, 1);
});

test("warm commands still expire at 200ms when connection establishment permits 10 seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const defaults = redisConfig({});
  const ctx = fixture({}, { connectTimeoutMs: defaults.connectTimeoutMs, commandTimeoutMs: defaults.commandTimeoutMs });
  t.after(() => ctx.transport.close());
  await ctx.transport.eval("initial", {});
  ctx.clients[0].eval = () => new Promise(() => {});
  const rejected = assert.rejects(ctx.transport.eval("hung", {}), { code: "REDIS_TIMEOUT" });
  await turn(); t.mock.timers.tick(199);
  assert.equal(ctx.transport.health().timeouts, 0);
  t.mock.timers.tick(1); await rejected;
  assert.equal(ctx.transport.health().lastFailure.phase, "command");
  assert.equal(ctx.transport.health().lastFailure.timeoutMs, 200);
  assert.equal(ctx.clients[0].destroyed, true); assert.equal(ctx.clients.length, 1);
  for (const signal of ctx.signals) assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("shutdown cancels a 10-second handshake and clears its deadline immediately", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const entered = deferred();
  const ctx = fixture({ connect() { this.isOpen = true; entered.resolve(); return new Promise(() => {}); } },
    { connectTimeoutMs: redisConfig({}).connectTimeoutMs, commandTimeoutMs: 200 });
  const rejected = assert.rejects(ctx.transport.eval("pending", {}), /closed/);
  await entered.promise; await ctx.transport.close(); await rejected;
  t.mock.timers.tick(10000);
  assert.equal(ctx.transport.health().timeouts, 0); assert.equal(ctx.warnings, 0);
  assert.equal(ctx.clients[0].destroyed, true); assert.equal(ctx.clients.length, 1);
  assert.equal(ctx.transport.health().status, "closed");
});

test("concurrent commands use one TLS/ACL connection and wait for its recovery epoch", async t => {
  const gate = deferred(), entered = deferred();
  const ctx = fixture({ async hSet(...args) { entered.resolve(); await gate.promise; ctx.epochWrites.push(args); } }, { commandTimeoutMs: 2000 });
  t.after(() => ctx.transport.close());
  const first = Promise.allSettled([ctx.transport.eval("read", {})]);
  await entered.promise;
  // The TCP client is ready but the recovery epoch is still pending. A new
  // arrival here must await that barrier rather than trusting isReady alone.
  const second = Promise.allSettled([ctx.transport.set("key", "value")]);
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.transport.health().commands, 0);
  assert.equal(ctx.transport.health().readyEvents, 1);
  assert.equal(ctx.transport.health().status, "connecting", "ready event cannot skip the recovery epoch");
  gate.resolve();
  assert.deepEqual(await first, [{ status: "fulfilled", value: "OK" }]);
  assert.deepEqual(await second, [{ status: "fulfilled", value: "OK" }]);
  assert.equal(ctx.epochWrites.length, 1); assert.equal(ctx.transport.health().status, "ready");
  assert.equal(ctx.options[0].disableOfflineQueue, true); assert.equal(ctx.options[0].commandsQueueMaxLength, 128);
  assert.equal(ctx.options[0].socket.reconnectStrategy, false);
  assert.ok(ctx.options[0].url.startsWith("rediss://acl:"));
  assert.ok(!JSON.stringify(ctx.transport.health()).includes("fixture-password"));
});

test("hung commands are bounded, close the socket and reconnect only after cooldown with a new epoch", async t => {
  const ctx = fixture(); t.after(() => ctx.transport.close());
  await ctx.transport.eval("first", {});
  ctx.clients[0].eval = () => new Promise(() => {});
  await assert.rejects(ctx.transport.eval("hung", {}), /timed out/);
  assert.equal(ctx.transport.health().lastFailure.phase, "command");
  assert.equal(ctx.transport.health().lastFailure.operation, "eval");
  assert.equal(ctx.transport.health().lastFailure.reason, "timeout");
  assert.equal(ctx.clients[0].destroyed, true); assert.equal(ctx.transport.health().status, "cooldown");
  await assert.rejects(ctx.transport.eval("too-early", {}), /temporarily unavailable/); assert.equal(ctx.clients.length, 1);
  ctx.advance(5000); await ctx.transport.eval("recovered", {});
  assert.equal(ctx.clients.length, 2); assert.equal(ctx.epochWrites.length, 2);
  assert.notEqual(ctx.epochWrites[0][2], ctx.epochWrites[1][2]); assert.equal(ctx.warnings, 1);
});

test("hung connection and shutdown cannot hold requests or leave a socket running", async () => {
  const hanging = fixture({ connect() { this.isOpen = true; return new Promise(() => {}); } });
  await assert.rejects(hanging.transport.eval("read", {}), /timed out/); assert.equal(hanging.clients[0].destroyed, true);
  assert.equal(hanging.transport.health().lastFailure.phase, "connect");
  assert.equal(hanging.transport.health().lastFailure.reason, "timeout");
  assert.equal(hanging.transport.health().lastFailure.timeoutMs, 100);
  await hanging.transport.close();
  const closing = fixture({ close() { return new Promise(() => {}); } });
  await closing.transport.eval("read", {}); await closing.transport.close();
  assert.equal(closing.clients[0].destroyed, true); assert.equal(closing.transport.health().status, "closed");
  await assert.rejects(closing.transport.eval("late", {}), /closed/); assert.equal(closing.clients.length, 1);
});

test("an unacknowledged recovery epoch is diagnosed separately and cannot admit cache commands", async t => {
  const ctx = fixture({ hSet() { return new Promise(() => {}); } });
  t.after(() => ctx.transport.close());
  await assert.rejects(ctx.transport.eval("read", {}), /timed out/);
  assert.equal(ctx.transport.health().lastFailure.phase, "recovery_epoch");
  assert.equal(ctx.transport.health().lastFailure.reason, "timeout");
  assert.equal(ctx.transport.health().lastFailure.timeoutMs, 100);
  assert.equal(ctx.transport.health().connections, 0);
  assert.equal(ctx.transport.health().commands, 0);
  assert.equal(ctx.clients[0].destroyed, true);
});

test("failure health and warnings contain fixed classifications without provider messages or credentials", async () => {
  for (const [code, message, reason] of [
    ["ECONNRESET", "provider private-host fixture-password", "network"],
    ["ENOTFOUND", "provider private-host fixture-password", "dns"],
    ["EAI_AGAIN", "provider private-host fixture-password", "dns"],
    ["CERT_HAS_EXPIRED", "provider private-host fixture-password", "tls"],
    [undefined, "WRONGPASS private-host fixture-password", "authentication"],
    [undefined, "NOPERM private-host fixture-password", "permission"],
    ["private-host fixture-password", "provider private-host fixture-password", "unknown"],
  ]) {
    const error = Object.assign(new Error(message), { code });
    const ctx = fixture({ async connect() { throw error; } });
    try {
      await assert.rejects(ctx.transport.eval("read", {}), candidate => candidate === error);
      const failure = ctx.transport.health().lastFailure;
      assert.equal(failure.phase, "connect"); assert.equal(failure.reason, reason);
      assert.deepEqual(ctx.warningDetails, [failure]);
      failure.reason = "modified snapshot";
      assert.equal(ctx.transport.health().lastFailure.reason, reason);
      const output = JSON.stringify([ctx.transport.health(), ctx.warningDetails]);
      assert.ok(!output.includes("private-host")); assert.ok(!output.includes("fixture-password"));
      assert.ok(!output.includes("rediss://")); assert.ok(!output.includes(message));
    } finally { await ctx.transport.close(); }
  }
});

test("a late failure from a retired socket cannot destroy its recovered successor", async t => {
  const ctx = fixture({}, { commandTimeoutMs: 2000 }), gate = deferred(); t.after(() => ctx.transport.close());
  await ctx.transport.eval("initial", {});
  const original = ctx.clients[0];
  original.eval = () => gate.promise.then(() => { throw new Error("late failure"); });
  original.set = async () => { throw new Error("first failure"); };
  // Retirement now rejects pending work immediately; the old underlying promise
  // may still reject later and must not disturb the replacement connection.
  const pending = ctx.transport.eval("pending", {}), rejected = assert.rejects(pending, /connection retired/);
  await turn(); await assert.rejects(ctx.transport.set("failing", "value"), /first failure/);
  ctx.advance(5000); await ctx.transport.eval("recovered", {});
  await rejected; gate.resolve(); await turn();
  assert.equal(ctx.clients.length, 2); assert.equal(ctx.clients[1].destroyed, undefined);
  assert.equal(ctx.transport.health().status, "ready");
});

test("graceful shutdown drains the existing connection", async () => {
  const ctx = fixture(); await ctx.transport.eval("read", {}); await ctx.transport.close();
  assert.equal(ctx.clients[0].graceful, true); assert.equal(ctx.clients[0].isOpen, false);
});

test("a persistent client serves concurrent warm commands without duplicate connections or retained abort listeners", async t => {
  const ctx = fixture(); t.after(() => ctx.transport.close());
  const warnings = [];
  const onWarning = warning => { if (warning.name === "MaxListenersExceededWarning") warnings.push(warning.name); };
  process.on("warning", onWarning); t.after(() => process.off("warning", onWarning));
  await Promise.all(Array.from({ length: 64 }, () => ctx.transport.eval("read", {})));
  await Promise.all(Array.from({ length: 64 }, () => ctx.transport.set("key", "value")));
  await turn();
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.epochWrites.length, 1);
  assert.equal(ctx.transport.health().connections, 1); assert.equal(ctx.transport.health().readyEvents, 1);
  assert.equal(ctx.transport.health().commands, 128);
  for (const event of ["error", "ready", "end"]) assert.equal(ctx.clients[0].listenerCount(event), 1);
  for (const signal of ctx.signals) assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.deepEqual(warnings, []);
});

test("connect resolution without isReady cannot write a recovery epoch or admit commands", async t => {
  const ctx = fixture({ async connect() { this.isOpen = true; } });
  t.after(() => ctx.transport.close());
  await assert.rejects(ctx.transport.eval("read", {}), { code: "REDIS_NOT_READY" });
  assert.equal(ctx.epochWrites.length, 0); assert.equal(ctx.transport.health().commands, 0);
  assert.equal(ctx.transport.health().lastFailure.phase, "connect");
  assert.equal(ctx.transport.health().lastFailure.reason, "not_ready");
  assert.equal(ctx.clients[0].destroyed, true);
});

test("readiness is rechecked after recovery acknowledgement before admitting any command", async t => {
  const ctx = fixture({ async hSet() { this.isReady = false; } });
  t.after(() => ctx.transport.close());
  await assert.rejects(ctx.transport.eval("read", {}), { code: "REDIS_NOT_READY" });
  assert.equal(ctx.transport.health().connections, 0); assert.equal(ctx.transport.health().commands, 0);
  assert.equal(ctx.transport.health().lastFailure.phase, "recovery_epoch");
  assert.equal(ctx.transport.health().lastFailure.reason, "not_ready");
});

test("an idle socket error enters cooldown immediately and concurrent recovery uses one replacement", async t => {
  const ctx = fixture(); t.after(() => ctx.transport.close());
  await ctx.transport.eval("initial", {});
  const original = ctx.clients[0];
  original.emit("error", Object.assign(new Error("fixture-private-provider-message"), { code: "ECONNRESET" }));
  assert.equal(ctx.transport.health().status, "cooldown");
  assert.equal(ctx.transport.health().lastFailure.phase, "socket");
  assert.equal(ctx.transport.health().lastFailure.reason, "network");
  assert.equal(ctx.transport.health().errorEvents, 1); assert.equal(ctx.transport.health().retryInMs, 5000);
  original.emit("error", new Error("late retired error")); original.emit("end");
  await assert.rejects(ctx.transport.eval("during-cooldown", {}), /temporarily unavailable/);
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.transport.health().errorEvents, 1);
  ctx.advance(5000);
  await Promise.all(Array.from({ length: 32 }, () => ctx.transport.eval("recovered", {})));
  original.isReady = true; original.emit("ready"); original.emit("error", new Error("retired"));
  assert.equal(ctx.clients.length, 2); assert.equal(ctx.clients[1].destroyed, undefined);
  assert.equal(ctx.transport.health().status, "ready"); assert.equal(ctx.transport.health().readyEvents, 2);
  assert.notEqual(ctx.epochWrites[0][2], ctx.epochWrites[1][2]); assert.equal(ctx.warnings, 1);
  assert.ok(!JSON.stringify(ctx.warningDetails).includes("fixture-private-provider-message"));
});

test("unexpected end events retire even a socket that is no longer marked open", async t => {
  const ctx = fixture(); t.after(() => ctx.transport.close());
  await ctx.transport.eval("initial", {});
  const original = ctx.clients[0]; original.isOpen = false; original.isReady = false;
  original.emit("end");
  assert.equal(original.destroyed, true); assert.equal(ctx.transport.health().disconnects, 1);
  assert.equal(ctx.transport.health().status, "cooldown");
  assert.equal(ctx.transport.health().lastFailure.operation, "end");
  assert.equal(ctx.transport.health().retryInMs, 5000);
});

test("a silent loss of warm-client readiness cannot trigger an immediate duplicate connection", async t => {
  const ctx = fixture(); t.after(() => ctx.transport.close());
  await ctx.transport.eval("initial", {}); ctx.clients[0].isReady = false;
  assert.notEqual(ctx.transport.health().status, "ready");
  await assert.rejects(ctx.transport.eval("not-ready", {}), { code: "REDIS_NOT_READY" });
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.transport.health().retryInMs, 5000);
  assert.equal(ctx.transport.health().lastFailure.reason, "not_ready");
  ctx.advance(5000); await ctx.transport.eval("recovered", {});
  assert.equal(ctx.clients.length, 2); assert.equal(ctx.transport.health().status, "ready");
});

test("an error event during connection cancels one shared flight without doubling backoff", async t => {
  const ctx = fixture({ connect() {
    this.isOpen = true;
    this.emit("error", Object.assign(new Error("fixture-network"), { code: "ECONNREFUSED" }));
    return new Promise(() => {});
  } });
  t.after(() => ctx.transport.close());
  const results = await Promise.allSettled([ctx.transport.eval("first", {}), ctx.transport.eval("second", {})]);
  assert.ok(results.every(result => result.status === "rejected"));
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.warnings, 1);
  assert.equal(ctx.transport.health().errorEvents, 1); assert.equal(ctx.transport.health().retryInMs, 5000);
  assert.equal(ctx.transport.health().lastFailure.phase, "connect");
  assert.equal(ctx.transport.health().timeouts, 0); assert.equal(ctx.transport.health().commands, 0);
});

test("an error event during recovery cannot bypass its epoch barrier or count failure twice", async t => {
  const ctx = fixture({ hSet() {
    this.emit("error", new Error("NOPERM fixture-private-credentials"));
    return new Promise(() => {});
  } });
  t.after(() => ctx.transport.close());
  await assert.rejects(ctx.transport.eval("read", {}));
  assert.equal(ctx.transport.health().lastFailure.phase, "recovery_epoch");
  assert.equal(ctx.transport.health().lastFailure.reason, "permission");
  assert.equal(ctx.transport.health().retryInMs, 5000); assert.equal(ctx.warnings, 1);
  assert.equal(ctx.transport.health().commands, 0); assert.equal(ctx.transport.health().connections, 0);
});

test("socket failure immediately aborts pending commands without waiting for their timeout", async t => {
  const ctx = fixture({}, { commandTimeoutMs: 2000 }); t.after(() => ctx.transport.close());
  await ctx.transport.eval("initial", {});
  ctx.clients[0].eval = () => new Promise(() => {});
  const rejected = assert.rejects(ctx.transport.eval("pending", {}), /retired/);
  await turn();
  ctx.clients[0].emit("error", Object.assign(new Error("fixture"), { code: "ECONNRESET" }));
  await rejected;
  assert.equal(ctx.transport.health().timeouts, 0); assert.equal(ctx.transport.health().retryInMs, 5000);
  for (const signal of ctx.signals) assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("closing during module loading is terminal and never creates a late client", async () => {
  const gate = deferred(), ctx = fixture({}, {}, gate);
  const rejected = assert.rejects(ctx.transport.eval("initial", {}), /closed/);
  await turn();
  const closing = ctx.transport.close(); assert.equal(ctx.transport.close(), closing);
  await closing; await rejected;
  gate.resolve(); await turn();
  assert.equal(ctx.clients.length, 0); assert.equal(ctx.transport.health().status, "closed");
});

test("closing during connect rejects the shared flight and destroys a late handshake completion", async () => {
  const gate = deferred(), entered = deferred();
  const ctx = fixture({ async connect() {
    this.isOpen = true; entered.resolve(); await gate.promise;
    this.isOpen = true; this.isReady = true; this.emit("ready");
  } });
  const rejected = assert.rejects(ctx.transport.eval("initial", {}), /closed/);
  await entered.promise;
  const closing = ctx.transport.close(); assert.equal(ctx.transport.close(), closing);
  await closing; await rejected;
  gate.resolve(); await turn();
  assert.equal(ctx.clients[0].destroyed, true); assert.equal(ctx.clients[0].isOpen, false);
  assert.equal(ctx.transport.health().readyEvents, 0); assert.equal(ctx.transport.health().connections, 0);
  assert.equal(ctx.transport.health().commands, 0); assert.equal(ctx.transport.health().status, "closed");
});

test("closing during recovery prevents a late epoch acknowledgement from admitting commands", async () => {
  const gate = deferred(), entered = deferred();
  const ctx = fixture({ async hSet() { entered.resolve(); await gate.promise; } });
  const rejected = assert.rejects(ctx.transport.eval("initial", {}), /closed/);
  await entered.promise; await ctx.transport.close(); await rejected;
  gate.resolve(); await turn();
  assert.equal(ctx.transport.health().connections, 0); assert.equal(ctx.transport.health().commands, 0);
  assert.equal(ctx.transport.health().status, "closed");
});

test("forced shutdown destroys a draining socket after close has already made isOpen false", async () => {
  let closes = 0;
  const ctx = fixture({ close() { closes++; this.isOpen = false; return new Promise(() => {}); } });
  await ctx.transport.eval("initial", {});
  const closing = ctx.transport.close(); assert.equal(ctx.transport.close(), closing);
  await closing;
  assert.equal(closes, 1); assert.equal(ctx.clients[0].destroyed, true);
  assert.equal(ctx.transport.health().timeouts, 1); assert.equal(ctx.warnings, 0);
});

test("shutdown is single-flight even when an abort listener re-enters close synchronously", async () => {
  const ctx = fixture({ eval() { return new Promise(() => {}); } });
  const rejected = assert.rejects(ctx.transport.eval("pending", {}), /closed/);
  await turn();
  let reentered;
  ctx.signals.at(-1).addEventListener("abort", () => { reentered = ctx.transport.close(); }, { once: true });
  const closing = ctx.transport.close();
  assert.equal(reentered, closing); await closing; await rejected;
  assert.equal(ctx.transport.health().status, "closed");
  for (const signal of ctx.signals) assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("failed probes back off exponentially to the cap and only successful commands reset the circuit", async t => {
  const overrides = { async connect() { throw Object.assign(new Error("fixture"), { code: "ECONNREFUSED" }); } };
  const ctx = fixture(overrides, { reconnectMinMs: 100, reconnectMaxMs: 800 });
  t.after(() => ctx.transport.close());
  for (const delay of [100, 200, 400, 800, 800]) {
    await assert.rejects(ctx.transport.eval("probe", {}));
    assert.equal(ctx.transport.health().retryInMs, delay);
    const count = ctx.clients.length; ctx.advance(delay); await turn();
    assert.equal(ctx.clients.length, count, "elapsed cooldown does not start a background reconnect");
  }
  overrides.connect = async function () { this.isOpen = true; this.isReady = true; this.emit("ready"); };
  await ctx.transport.eval("recovered", {});
  ctx.clients.at(-1).emit("error", Object.assign(new Error("fixture"), { code: "ECONNRESET" }));
  assert.equal(ctx.transport.health().retryInMs, 100);
});

test("repeated command failures keep exponential backoff even when TCP and epoch recovery succeed", async t => {
  const ctx = fixture({ async eval() { throw new Error("NOPERM fixture"); } }, { reconnectMinMs: 100, reconnectMaxMs: 800 });
  t.after(() => ctx.transport.close());
  for (const delay of [100, 200, 400, 800]) {
    await assert.rejects(ctx.transport.eval("read", {}), /NOPERM/);
    assert.equal(ctx.transport.health().retryInMs, delay); ctx.advance(delay);
  }
  assert.equal(ctx.clients.length, 4); assert.equal(ctx.warnings, 1);
});

test("cache admission never waits for a cold shared handshake and notifies only after the epoch", async t => {
  const gate = deferred(), epoch = deferred();
  const ctx = fixture({ hSet: () => epoch.promise }, {}, gate);
  t.after(() => ctx.transport.close());
  let notifications = 0;
  const unsubscribe = ctx.transport.onReady(() => { notifications++; });
  for (let i = 0; i < 100; i++) assert.equal(ctx.transport.prepare(), false);
  assert.equal(ctx.clients.length, 0);
  gate.resolve(); await turn();
  assert.equal(ctx.clients.length, 1); assert.equal(ctx.transport.prepare(), false);
  assert.deepEqual(ctx.information, ["connecting"], "raw Redis ready must not imply epoch readiness");
  assert.equal(notifications, 0); assert.equal(ctx.transport.health().commands, 0);
  epoch.resolve(); await ctx.transport.connect();
  assert.equal(notifications, 1); assert.equal(ctx.transport.prepare(), true);
  assert.deepEqual(ctx.information, ["connecting", "ready"]);
  assert.equal(ctx.transport.health().connections, 1);
  unsubscribe();
});

test("background recovery survives startup failure and resumes without API traffic using capped backoff", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const ctx = fixture({ async connect() {
    attempts++;
    if (attempts <= 4) throw Object.assign(new Error("fixture offline"), { code: "ECONNREFUSED" });
    this.isOpen = true; this.isReady = true; this.emit("ready");
  } }, { reconnectMinMs: 100, reconnectMaxMs: 400 });
  t.after(() => ctx.transport.close());
  let ready = 0;
  ctx.transport.onReady(() => { ready++; });
  assert.equal(ctx.transport.prepare(), false);
  await turn();
  for (const [i, delay] of [100, 200, 400, 400].entries()) {
    assert.equal(attempts, i + 1); assert.equal(ctx.transport.health().retryInMs, delay);
    assert.equal(ctx.transport.health().retryScheduled, true);
    for (let request = 0; request < 100; request++) assert.equal(ctx.transport.prepare(), false);
    ctx.advance(delay - 1); t.mock.timers.tick(delay - 1); await turn();
    assert.equal(attempts, i + 1);
    ctx.advance(1); t.mock.timers.tick(1); await turn();
  }
  assert.equal(attempts, 5); assert.equal(ready, 1);
  assert.equal(ctx.transport.prepare(), true); assert.equal(ctx.transport.health().retryScheduled, false);
  assert.equal(await ctx.transport.eval("healthy", {}), "OK");
  ctx.clients[4].emit("error", Object.assign(new Error("fixture disconnect"), { code: "ECONNRESET" }));
  assert.equal(ctx.transport.health().retryInMs, 100, "a successful warm command resets backoff");
  ctx.advance(100); t.mock.timers.tick(100); await turn();
  assert.equal(attempts, 6); assert.equal(ready, 2); assert.equal(ctx.transport.prepare(), true);
  assert.ok(ctx.clients.slice(0, 5).every(client => client.destroyed));
  await ctx.transport.close();
  ctx.advance(10_000); t.mock.timers.tick(10_000); await turn();
  assert.equal(attempts, 6); assert.equal(ctx.transport.prepare(), false);
});

test("shutdown removes a scheduled background retry and its readiness subscribers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ctx = fixture({ async connect() { throw new Error("fixture offline"); } });
  let notifications = 0;
  ctx.transport.onReady(() => { notifications++; });
  ctx.transport.prepare(); await turn();
  assert.equal(ctx.transport.health().retryScheduled, true);
  await ctx.transport.close();
  assert.equal(ctx.transport.health().retryScheduled, false);
  ctx.advance(60_000); t.mock.timers.tick(60_000); await turn();
  assert.equal(ctx.clients.length, 1); assert.equal(notifications, 0);
  assert.equal(ctx.transport.prepare(), false);
});

test("source read concurrency and queue size stay bounded; overload and queue expiry are real 503 errors", async () => {
  const limiter = createReadLimiter({ maxConcurrent: 1, maxQueued: 1, queueTimeoutMs: 30 }), gate = deferred();
  const leader = limiter.run(() => gate.promise); await turn();
  const queued = limiter.run(async () => "queued");
  await assert.rejects(limiter.run(async () => assert.fail("must not run")), { statusCode: 503 });
  await assert.rejects(queued, { statusCode: 503 });
  assert.equal(limiter.stats().active, 1); assert.equal(limiter.stats().queued, 0);
  gate.resolve("complete"); assert.equal(await leader, "complete");
  assert.equal(await limiter.run(async () => "next"), "next"); assert.equal(limiter.stats().active, 0);
});

test("limiter shutdown removes queued timers/listeners and waits only for admitted reads", async () => {
  const limiter = createReadLimiter({ maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 30_000 });
  const gate = deferred(), signal = new AbortController();
  const first = limiter.run(() => gate.promise); await turn();
  const queued = limiter.run(() => assert.fail("closed queue cannot execute"), { signal: signal.signal });
  assert.equal(getEventListeners(signal.signal, "abort").length, 1);
  const rejected = assert.rejects(queued, { statusCode: 503, code: "READ_LIMITER_CLOSED" });
  const idle = limiter.whenIdle(); assert.equal(limiter.whenIdle(), idle);
  limiter.close(); limiter.close(); signal.abort(); await rejected;
  assert.equal(getEventListeners(signal.signal, "abort").length, 0);
  assert.equal(limiter.stats().queued, 0); assert.equal(limiter.stats().active, 1);
  await assert.rejects(limiter.run(() => assert.fail("new work cannot execute")), { code: "READ_LIMITER_CLOSED" });
  gate.resolve("complete"); assert.equal(await first, "complete"); await idle;
  assert.equal(limiter.stats().active, 0); assert.equal(limiter.stats().closed, true);
});

test("installed official client supports the verified TLS URL and bounded command API", async () => {
  const { createClient } = await import("redis");
  const client = createClient({ url: "rediss://fixture:fixture@localhost:6380", disableOfflineQueue: true,
    socket: { reconnectStrategy: false, connectTimeout: 300 } });
  assert.equal(client.options.socket.tls, true); assert.equal(client.options.username, "fixture");
  assert.equal(typeof client.withCommandOptions, "function"); assert.equal(typeof client.close, "function");
  assert.equal(client.isOpen, false);
});

test("a real in-flight command timeout closes its socket and rejects concurrent commands without offline replay", { timeout: 30_000 }, async t => {
  const sockets = new Set(), closed = deferred();
  let accepts = 0, receivedReads = 0;
  // Minimal RESP2 fixture: acknowledge client initialization/recovery, then
  // deliberately withhold EVAL replies. No Redis service or database is used.
  const server = createServer(socket => {
    accepts++; sockets.add(socket); let buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("close", () => { sockets.delete(socket); closed.resolve(); });
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length) {
        let cursor = buffer.indexOf("\r\n");
        if (cursor < 0) return;
        const count = Number(buffer.subarray(1, cursor).toString());
        if (buffer[0] !== 42 || !Number.isInteger(count) || count < 1 || count > 32) return socket.destroy();
        cursor += 2; const args = [];
        for (let i = 0; i < count; i++) {
          const line = buffer.indexOf("\r\n", cursor);
          if (line < 0) return;
          const size = Number(buffer.subarray(cursor + 1, line).toString());
          if (buffer[cursor] !== 36 || !Number.isInteger(size) || size < 0) return socket.destroy();
          if (buffer.length < line + 2 + size + 2) return;
          args.push(buffer.subarray(line + 2, line + 2 + size).toString());
          cursor = line + 2 + size + 2;
        }
        buffer = buffer.subarray(cursor);
        if (args[0] === "EVAL") receivedReads++;
        else socket.write(args[0] === "HSET" ? ":1\r\n" : "+OK\r\n");
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = { ...redisConfig({ REDIS_ENABLED: "true", REDIS_URL: `redis://127.0.0.1:${server.address().port}` }), commandTimeoutMs: 200 };
  const transport = createRedisTransport(config, "isolated-command-timeout", { warn: () => {} });
  t.after(async () => {
    await transport.close(); for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const results = await Promise.allSettled([
    transport.eval("return 1", { keys: [], arguments: [] }),
    transport.eval("return 2", { keys: [], arguments: [] }),
  ]);
  await closed.promise;
  assert.ok(results.every(result => result.status === "rejected"));
  assert.ok(results.some(result => result.reason.code === "REDIS_TIMEOUT"));
  assert.equal(receivedReads, 2); assert.equal(accepts, 1); assert.equal(sockets.size, 0);
  assert.equal(transport.health().status, "cooldown");
  assert.equal(transport.health().lastFailure.phase, "command");
  assert.equal(transport.health().lastFailure.timeoutMs, 200);
  await assert.rejects(transport.eval("return 3", { keys: [], arguments: [] }), /temporarily unavailable/);
  assert.equal(accepts, 1, "cooldown does not replay pending commands or reconnect per request");
});

test("the real client fails open when an isolated TCP endpoint accepts but never completes the Redis handshake", async t => {
  const sockets = new Set();
  const server = createServer(socket => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = { ...redisConfig({ REDIS_ENABLED: "true", REDIS_URL: `redis://127.0.0.1:${server.address().port}` }), connectTimeoutMs: 100 };
  const transport = createRedisTransport(config, "isolated-handshake", { warn: () => {} });
  const { createRedisReadCache } = await import("../src/realtime/redisReadCache.js");
  const cache = createRedisReadCache({ transport, namespace: "isolated-handshake" });
  t.after(async () => { await cache.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  let calls = 0;
  const result = await cache.readThrough("report", async () => { calls++; return "authoritative source"; }, { maxAgeMs: 1000 });
  assert.equal(result.value, "authoritative source"); assert.equal(calls, 1);
  assert.equal(transport.health().status, "connecting"); assert.equal(transport.health().commands, 0);
  await assert.rejects(transport.connect());
  assert.equal(transport.health().status, "cooldown"); assert.ok(transport.health().timeouts > 0);
});

test("shutdown is terminal for the singleton even if a late callback asks for Redis", async t => {
  const { getRedisReadCache, closeRedisReadCache, getRedisCacheHealth } = await import("../src/realtime/redisReadCache.js");
  const previous = { REDIS_ENABLED: process.env.REDIS_ENABLED, REDIS_URL: process.env.REDIS_URL, DASHBOARD_CACHE: process.env.DASHBOARD_CACHE };
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, { REDIS_ENABLED: "true", REDIS_URL: "redis://127.0.0.1:1", DASHBOARD_CACHE: "on" });
  assert.equal(getRedisReadCache(), getRedisReadCache()); assert.equal(getRedisCacheHealth().status, "idle");
  await closeRedisReadCache();
  assert.equal(getRedisReadCache(), null); assert.equal(getRedisCacheHealth().status, "closed");
});
