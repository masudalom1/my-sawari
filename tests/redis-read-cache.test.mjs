import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { redisConfig } from "../src/config/redis.js";
import { createRedisTransport } from "../src/services/redis.service.js";
import { createRedisReadCache, jitteredTtl, REDIS_SCRIPTS } from "../src/realtime/redisReadCache.js";

// An atomic transport double exercises client protocol and failures. Live Lua
// execution has a separate opt-in test against TEST_REDIS_URL below.
function transportDouble() {
  const values = new Map(), locks = new Map(), versions = new Map();
  let epoch = "initial", resetCalls = 0;
  const version = topics => `${epoch}:${topics.map(topic => versions.get(topic) || 0).join(":")}`;
  const transport = {
    values, locks,
    get resetCalls() { return resetCalls; },
    reset() { resetCalls++; },
    async set(key, value) {
      if (locks.has(key)) return null;
      locks.set(key, value); return "OK";
    },
    async eval(script, { keys, arguments: args }) {
      if (script === REDIS_SCRIPTS.invalidate) {
        const topics = JSON.parse(args[1]);
        versions.set("*", (versions.get("*") || 0) + 1);
        if (!topics.length) epoch = args[0];
        for (const topic of topics) versions.set(topic, (versions.get(topic) || 0) + 1);
        return 1;
      }
      if (script === REDIS_SCRIPTS.release) {
        if (locks.get(keys[0]) === args[0]) locks.delete(keys[0]);
        return 1;
      }
      const current = version(JSON.parse(args[1]));
      if (script === REDIS_SCRIPTS.read) {
        const entry = values.get(keys[1]);
        return [current, entry?.version === current ? entry.value : null, entry?.version === current ? 1000 : 0];
      }
      if (script === REDIS_SCRIPTS.put) {
        if (current !== args[2] || locks.get(keys[2]) !== args[3]) return 0;
        values.set(keys[1], { value: args[4], version: current, ttl: Number(args[5]) }); return 1;
      }
      throw new Error("Unexpected script");
    },
  };
  return transport;
}
const policy = { topics: ["payments", "permissions"], maxAgeMs: 300_000 };
const fixture = (options = {}) => {
  const transport = transportDouble();
  return { transport, cache: createRedisReadCache({ transport, namespace: "test", ...options }) };
};
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function recoveringFixture(options = {}) {
  const transport = transportDouble(), listeners = new Set();
  let ready = false, commands = 0, epoch = 0;
  const evaluate = transport.eval;
  transport.eval = (...args) => { commands++; assert.equal(ready, true); return evaluate(...args); };
  transport.prepare = () => ready;
  transport.onReady = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  const cache = createRedisReadCache({ transport, namespace: "recovery", ...options });
  return { cache, transport, listeners, get commands() { return commands; },
    offline() { ready = false; },
    async recover() {
      ready = true;
      // The real transport rotates this epoch before notifying readiness.
      await evaluate(REDIS_SCRIPTS.invalidate, { keys: [], arguments: [String(++epoch), "[]"] });
      for (const listener of listeners) listener();
    },
  };
}

test("initialization and repeated outages bypass Redis immediately while preserving source single flight", async t => {
  const ctx = recoveringFixture({ sourceLimits: { maxConcurrent: 2, maxQueued: 4 } });
  t.after(() => ctx.cache.close());
  const gate = deferred(); let calls = 0;
  const compute = async () => { calls++; await gate.promise; return "authoritative"; };
  const reads = Array.from({ length: 8 }, () => ctx.cache.readThrough("tenant/session", compute, policy));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); assert.equal(ctx.commands, 0);
  gate.resolve(); assert.ok((await Promise.all(reads)).every(result => result.value === "authoritative"));
  await ctx.cache.readThrough("tenant/session", compute, policy);
  assert.equal(calls, 2); assert.equal(ctx.commands, 0); assert.equal(ctx.cache.stats().failures, 0);
});

test("outage invalidations return promptly, stay fenced and flush before recovered cache hits", async t => {
  let recovered = 0;
  const ctx = recoveringFixture({ onRecovery: () => { recovered++; } });
  t.after(() => ctx.cache.close());
  await ctx.recover();
  await ctx.cache.readThrough("tenant-a", async () => "old-a", policy);
  await ctx.cache.readThrough("tenant-b", async () => "old-b", policy);
  ctx.offline(); const before = ctx.commands;
  await Promise.all([ctx.cache.invalidate(["payments"]), ctx.cache.invalidate(["permissions"])]);
  assert.equal(ctx.commands, before); assert.equal(ctx.cache.stats().invalidationPending, true);
  assert.equal((await ctx.cache.readThrough("tenant-a", async () => "outage-a", policy)).value, "outage-a");
  assert.equal(ctx.commands, before);
  await ctx.recover();
  const result = await ctx.cache.readThrough("tenant-a", async () => "new-a", policy);
  assert.equal(result.source, "miss"); assert.equal(result.value, "new-a");
  assert.equal(ctx.cache.stats().invalidationPending, false); assert.equal(recovered, 2);
  assert.equal((await ctx.cache.readThrough("tenant-a", () => assert.fail("must hit"), policy)).value, "new-a");
  assert.equal((await ctx.cache.readThrough("tenant-b", async () => "new-b", policy)).value, "new-b");
  assert.equal((await ctx.cache.readThrough("tenant-a", () => assert.fail("tenant must remain isolated"), policy)).value, "new-a");
});

test("recovery retires pre-outage computations and followers join a fresh generation", async t => {
  for (const initiallyReady of [false, true]) {
    const ctx = recoveringFixture(); t.after(() => ctx.cache.close());
    if (initiallyReady) await ctx.recover();
    const entered = deferred(), complete = deferred();
    const old = ctx.cache.readThrough("tenant/session", async () => { entered.resolve(); await complete.promise; return "old"; }, policy);
    await entered.promise;
    const follower = ctx.cache.readThrough("tenant/session", async () => "new", policy);
    ctx.offline(); await ctx.cache.invalidate(["payments"]); await ctx.recover();
    complete.resolve();
    const prior = await old;
    assert.equal(prior.value, "old"); assert.equal(prior.shareable, false);
    assert.notEqual(prior.generation, ctx.cache.getGeneration());
    assert.equal((await follower).value, "new");
    assert.equal((await ctx.cache.readThrough("tenant/session", () => assert.fail("must hit fresh"), policy)).value, "new");
    assert.ok([...ctx.transport.values.values()].every(entry => entry.value !== "old"));
  }
});

test("a source read outliving its socket never waits for reconnection to publish or release its lease", { timeout: 2000 }, async t => {
  const ctx = recoveringFixture(); t.after(() => ctx.cache.close());
  await ctx.recover();
  const entered = deferred(), complete = deferred();
  const pending = ctx.cache.readThrough("scope", async () => { entered.resolve(); await complete.promise; return "authoritative"; }, policy);
  await entered.promise;
  const before = ctx.commands;
  ctx.offline();
  // A regression would join a long new connect flight from put/release here.
  ctx.transport.eval = () => new Promise(() => {});
  complete.resolve();
  const result = await pending;
  assert.equal(result.value, "authoritative"); assert.equal(result.shareable, false);
  assert.equal(ctx.commands, before); assert.equal(ctx.transport.values.size, 0);
  assert.equal(ctx.cache.stats().pending, 0);
});

test("closing unsubscribes from recovery and cannot flush deferred writes or resume reads", async () => {
  const ctx = recoveringFixture();
  await ctx.cache.invalidate(["payments"]);
  assert.equal(ctx.listeners.size, 1);
  await ctx.cache.close(); const before = ctx.commands;
  assert.equal(ctx.listeners.size, 0);
  await ctx.recover();
  assert.equal(ctx.commands, before);
  await assert.rejects(ctx.cache.readThrough("scope", () => assert.fail("closed"), policy), { code: "READ_CACHE_CLOSED" });
});

test("the actual transport and read-cache recovery barriers resume Lua caching after startup fallback", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const atomic = transportDouble(), clients = [];
  let clock = 1000, offline = true, computes = 0;
  class Client extends EventEmitter {
    isOpen = false; isReady = false;
    async connect() {
      if (offline) throw Object.assign(new Error("fixture offline"), { code: "ECONNREFUSED" });
      this.isOpen = true; this.isReady = true; this.emit("ready");
    }
    withCommandOptions() { return this; }
    hSet(_key, _field, epoch) { return atomic.eval(REDIS_SCRIPTS.invalidate, { keys: [], arguments: [epoch, "[]"] }); }
    eval(...args) { return atomic.eval(...args); }
    set(...args) { return atomic.set(...args); }
    async close() { this.destroy(); }
    destroy() { this.isOpen = false; this.isReady = false; }
  }
  const transport = createRedisTransport({ ...redisConfig({}), reconnectMinMs: 100, reconnectMaxMs: 400 }, "fixture", {
    now: () => clock, random: () => 0, warn: () => {},
    loadClient: async () => ({ createClient: () => { const client = new Client(); clients.push(client); return client; } }),
  });
  const cache = createRedisReadCache({ transport, namespace: "integrated-recovery" });
  t.after(() => cache.close());
  const compute = async () => `source-${++computes}`;
  assert.equal((await cache.readThrough("tenant/session", compute, policy)).value, "source-1");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transport.health().status, "cooldown");
  await cache.invalidate(["payments"]);
  assert.equal((await cache.readThrough("tenant/session", compute, policy)).value, "source-2");
  assert.equal(atomic.values.size, 0); assert.equal(clients.length, 1);
  offline = false; clock += 100; t.mock.timers.tick(100);
  await transport.connect();
  const recovered = await cache.readThrough("tenant/session", compute, policy);
  assert.equal(recovered.value, "source-3"); assert.equal(recovered.source, "miss");
  assert.equal(cache.stats().invalidationPending, false); assert.equal(cache.stats().recoveries, 1);
  assert.equal((await cache.readThrough("tenant/session", compute, policy)).source, "redis");
  assert.equal(computes, 3); assert.equal(clients.length, 2);
  assert.equal(transport.health().retryScheduled, false);
});

test("same-process read deduplication and topic invalidation preserve MongoDB authority", async () => {
  const { cache } = fixture(); let calls = 0;
  const compute = async () => JSON.stringify({ count: ++calls });
  const results = await Promise.all(Array.from({ length: 8 }, () => cache.readThrough("session/tenant/permissions", compute, policy)));
  assert.ok(results.every(result => result.value === '{"count":1}'));
  assert.equal(calls, 1); assert.equal(cache.stats().coalesced, 7);
  assert.equal((await cache.readThrough("session/tenant/permissions", compute, policy)).source, "redis");
  await cache.invalidate(["expenses"]);
  await cache.readThrough("session/tenant/permissions", compute, policy); assert.equal(calls, 1);
  await cache.invalidate(["permissions"]);
  await cache.readThrough("session/tenant/permissions", compute, policy); assert.equal(calls, 2);
  await cache.invalidate();
  await cache.readThrough("session/tenant/permissions", compute, policy); assert.equal(calls, 3);
});

test("an unacknowledged invalidation bypasses old Redis values until the fence recovers", async () => {
  for (const topics of [["payments"], undefined]) {
  const { cache, transport } = fixture();
  const compute = async () => "fresh-after-mutation";
  await cache.readThrough("scope", async () => "before-mutation", policy);
  const evaluate = transport.eval;
  let failing = true;
  transport.eval = async (script, args) => {
    if (failing && script === REDIS_SCRIPTS.invalidate) throw new Error("fixture fence unavailable");
    return evaluate(script, args);
  };
  await cache.invalidate(topics);
  const fallback = await cache.readThrough("scope", compute, policy);
  assert.equal(fallback.value, "fresh-after-mutation");
  assert.notEqual(fallback.source, "redis");
  failing = false;
  const recovered = await cache.readThrough("scope", compute, policy);
  assert.equal(recovered.value, "fresh-after-mutation");
  assert.notEqual(recovered.source, "redis", "recovery must invalidate the old entry before a Redis hit is allowed");
  assert.equal((await cache.readThrough("scope", compute, policy)).source, "redis");
  }
});

test("two instances share a distributed lease and the follower reads its published value", async () => {
  const transport = transportDouble(), entered = deferred(), complete = deferred();
  const first = createRedisReadCache({ transport, namespace: "shared" });
  const second = createRedisReadCache({ transport, namespace: "shared" });
  let calls = 0;
  const leader = first.readThrough("scope", async () => { calls++; entered.resolve(); await complete.promise; return "fresh"; }, policy);
  await entered.promise;
  const follower = second.readThrough("scope", async () => { calls++; return "duplicate"; }, policy);
  complete.resolve();
  assert.equal((await leader).value, "fresh"); assert.equal((await follower).value, "fresh");
  assert.equal(calls, 1);
});

test("remote invalidation prevents an old computation publishing; its follower revalidates", async () => {
  const transport = transportDouble(), entered = deferred(), complete = deferred();
  const first = createRedisReadCache({ transport, namespace: "shared" });
  const second = createRedisReadCache({ transport, namespace: "shared" });
  const old = first.readThrough("scope", async () => { entered.resolve(); await complete.promise; return "old"; }, policy);
  await entered.promise;
  const follower = first.readThrough("scope", async () => "new", policy);
  await second.invalidate(["payments"]);
  complete.resolve();
  assert.equal((await old).value, "old");
  assert.equal((await follower).value, "new");
  assert.equal((await second.readThrough("scope", () => assert.fail("must hit"), policy)).value, "new");
  assert.ok(first.stats().rejectedWrites >= 1);
});

test("local invalidation separates new flights and prevents late old publication", async () => {
  const { cache } = fixture(), entered = deferred(), complete = deferred();
  const old = cache.readThrough("scope", async () => { entered.resolve(); await complete.promise; return "old"; }, policy);
  await entered.promise;
  await cache.invalidate(["payments"]);
  complete.resolve(); await old;
  assert.equal((await cache.readThrough("scope", async () => "new", policy)).value, "new");
  assert.equal((await cache.readThrough("scope", () => assert.fail("must hit"), policy)).value, "new");
});

test("failed Redis reads and publication fail open, without retrying the source", async () => {
  for (const phase of ["read", "put"]) {
    const { transport, cache } = fixture(); const original = transport.eval;
    transport.eval = async (script, options) => {
      if (script === REDIS_SCRIPTS[phase]) throw new Error("Redis fixture failure");
      return original(script, options);
    };
    let calls = 0;
    assert.equal((await cache.readThrough("scope", async () => { calls++; return "MongoDB result"; }, policy)).value, "MongoDB result");
    assert.equal(calls, 1); assert.equal(transport.resetCalls, 1); assert.equal(cache.stats().failures, 1);
  }
});

test("source errors are shared, never retained and never retried as Redis failures", async () => {
  const { cache } = fixture(); let calls = 0; const error = new Error("database failed");
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => cache.readThrough("failed", async () => { calls++; throw error; }, policy)));
  assert.equal(calls, 1); assert.ok(results.every(result => result.reason === error));
  assert.equal(cache.stats().failures, 0);
  assert.equal((await cache.readThrough("failed", async () => "retry", policy)).value, "retry");
});

test("oversized results are shared transiently and TTL jitter never extends freshness", async () => {
  const { cache, transport } = fixture({ maxEntryBytes: 4 }); let calls = 0;
  await Promise.all(Array.from({ length: 8 }, () => cache.readThrough("big", async () => { calls++; return "oversize"; }, policy)));
  assert.equal(calls, 1); assert.equal(transport.values.size, 0);
  await cache.readThrough("big", async () => { calls++; return "oversize"; }, policy); assert.equal(calls, 2);
  for (const random of [0, 0.5, 0.999]) assert.ok(jitteredTtl(30_000, () => random) >= 27_000 && jitteredTtl(30_000, () => random) <= 30_000);
});

test("expired lease owners cannot publish or delete their successor's lock", async () => {
  const { cache, transport } = fixture(), entered = deferred(), complete = deferred();
  const task = cache.readThrough("scope", async () => { entered.resolve(); await complete.promise; return "old"; }, policy);
  await entered.promise;
  const lock = [...transport.locks.keys()][0]; transport.locks.set(lock, "new-owner");
  complete.resolve(); await task;
  assert.equal(transport.values.size, 0); assert.equal(transport.locks.get(lock), "new-owner");
});

test("lease contention has a bounded wait and then reads MongoDB", async () => {
  let clock = 0; const { cache, transport } = fixture({ now: () => clock, sleep: async ms => { clock += ms; }, waitMs: 100 });
  transport.set = async () => null;
  assert.equal((await cache.readThrough("scope", async () => "fresh source", policy)).value, "fresh source");
  assert.ok(clock >= 100 && clock < 180); assert.ok(cache.stats().lockWaits > 0); assert.equal(cache.stats().bypasses, 1);
});

test("simultaneous invalidations coalesce dependencies while full retirement wins", async () => {
  const { cache, transport } = fixture(), commands = [], original = transport.eval;
  transport.eval = async (script, options) => {
    if (script === REDIS_SCRIPTS.invalidate) commands.push(JSON.parse(options.arguments[1]));
    return original(script, options);
  };
  await Promise.all([cache.invalidate(["payments"]), cache.invalidate(["permissions"]), cache.invalidate(["payments"])]);
  assert.equal(commands.length, 1); assert.deepEqual(commands[0].sort(), ["payments", "permissions"]);
  await Promise.all([cache.invalidate(["payments"]), cache.invalidate()]);
  assert.deepEqual(commands[1], []);
});

test("shared flights are bounded and Redis keys contain no raw private scope", async () => {
  const { cache, transport } = fixture({ maxPending: 1 }), entered = deferred(), complete = deferred();
  const original = transport.eval, keys = [];
  transport.eval = async (script, options) => { keys.push(...options.keys); return original(script, options); };
  const task = cache.readThrough("opaque-session-and-tenant", async () => { entered.resolve(); await complete.promise; return "first"; }, policy);
  await entered.promise;
  assert.equal((await cache.readThrough("another-scope", async () => "source bypass", policy)).source, "bypass");
  assert.equal(cache.stats().pending, 1);
  assert.ok(keys.every(key => !key.includes("opaque-session-and-tenant")));
  complete.resolve(); await task;
  assert.equal(cache.stats().pending, 0);
});

test("closing the cache retires flights and cannot restart its transport", async () => {
  const { cache, transport } = fixture();
  await cache.readThrough("scope", async () => "cached", policy);
  await cache.close();
  transport.eval = () => assert.fail("closed caches must not execute Redis commands");
  await cache.invalidate(["payments"]);
  await assert.rejects(cache.readThrough("scope", () => assert.fail("shutdown cannot start new work"), policy), { statusCode: 503, code: "READ_CACHE_CLOSED" });
});

test("shutdown rejects queued reports, drains active reads and releases their lease before closing transport", async () => {
  const { cache, transport } = fixture({ sourceLimits: { maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 1000 } });
  const gate = deferred(), entered = deferred();
  let closed = 0, secondRan = false;
  transport.close = async () => { closed++; assert.equal(transport.locks.size, 0); };
  const first = cache.readThrough("first", async () => { entered.resolve(); await gate.promise; return "complete"; }, policy);
  await entered.promise;
  const queued = cache.readThrough("queued", async () => { secondRan = true; return "must not execute"; }, policy);
  const rejected = assert.rejects(queued, { statusCode: 503, code: "READ_LIMITER_CLOSED" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.stats().source.queued, 1);
  const closing = cache.close(); assert.equal(cache.close(), closing);
  await rejected;
  assert.equal(cache.stats().source.queued, 0); assert.equal(closed, 0);
  gate.resolve(); assert.equal((await first).value, "complete");
  await closing;
  assert.equal(closed, 1); assert.equal(secondRan, false);
  assert.equal(cache.stats().pending, 0); assert.equal(cache.stats().source.active, 0);
  assert.equal(transport.values.size, 0, "an in-flight pre-shutdown result cannot be published");
});

test("freshness policy and namespace version cannot reuse a longer-lived or older result", async () => {
  const transport = transportDouble(), first = createRedisReadCache({ transport, namespace: "scoped", version: "v2" });
  let calls = 0; const compute = async () => String(++calls);
  await first.readThrough("report", compute, policy);
  await first.readThrough("report", compute, { ...policy, maxAgeMs: 30_000 });
  const nextVersion = createRedisReadCache({ transport, namespace: "scoped", version: "v3" });
  await nextVersion.readThrough("report", compute, policy); assert.equal(calls, 3);
});

test("corrupt Redis payloads are recomputed and failed HTTP envelopes are never retained", async () => {
  const { cache, transport } = fixture();
  const validate = text => { try { return JSON.parse(text).success === true; } catch { return false; } };
  const jsonPolicy = { ...policy, validate };
  await cache.readThrough("report", async () => '{"success":true,"amount":10}', jsonPolicy);
  const entry = [...transport.values.values()][0]; entry.value = "corrupted-json";
  let calls = 0;
  const fresh = await cache.readThrough("report", async () => { calls++; return '{"success":true,"amount":20}'; }, jsonPolicy);
  assert.equal(calls, 1); assert.equal(JSON.parse(fresh.value).amount, 20); assert.ok(cache.stats().invalidPayloads > 0);
  for (const body of ['{"success":false,"message":"error"}', 'null', 'undefined']) {
    await cache.readThrough(body, async () => body, jsonPolicy);
  }
  assert.equal(transport.values.size, 1);
});

test("Redis outages cap source reads and retain same-key single-flight execution", async () => {
  const { cache, transport } = fixture({ sourceLimits: { maxConcurrent: 2, maxQueued: 4, queueTimeoutMs: 2000 } });
  transport.eval = async () => { throw new Error("unavailable"); };
  const gate = deferred(); let active = 0, peak = 0, calls = 0;
  const compute = async () => { calls++; peak = Math.max(peak, ++active); await gate.promise; active--; return "authoritative"; };
  const reads = Array.from({ length: 6 }, (_, i) => cache.readThrough(`scope-${i}`, compute, policy));
  const same = cache.readThrough("scope-0", compute, policy);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.stats().source.active, 2); assert.equal(cache.stats().source.queued, 4);
  await assert.rejects(cache.readThrough("overload", compute, policy), { statusCode: 503 });
  gate.resolve(); const results = await Promise.all([...reads, same]);
  assert.equal(calls, 6); assert.equal(peak, 2); assert.ok(results.every(result => result.value === "authoritative"));
});

test("live Redis Lua: invalidation, cross-instance locking, TTL and namespace byte bounds", { skip: !process.env.TEST_REDIS_URL }, async (t) => {
  const { createClient } = await import("redis");
  const client = createClient({ url: process.env.TEST_REDIS_URL, disableOfflineQueue: true,
    socket: { connectTimeout: 500, reconnectStrategy: false } });
  client.on("error", () => {}); await client.connect();
  const touched = new Set();
  t.after(async () => { try { if (touched.size) await client.unlink([...touched]); } finally { client.destroy(); } });
  const transport = {
    eval: (script, options) => { options.keys.forEach(key => touched.add(key)); return client.eval(script, options); },
    set: (key, value, options) => { touched.add(key); return client.set(key, value, options); },
  };
  const namespace = `integration-${crypto.randomUUID()}`;
  const first = createRedisReadCache({ transport, namespace, maxBytes: 64, maxEntryBytes: 32, maxEntries: 2 });
  const second = createRedisReadCache({ transport, namespace, maxBytes: 64, maxEntryBytes: 32, maxEntries: 2 });
  const short = { ...policy, maxAgeMs: 1000 };
  let calls = 0;
  const compute = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); return "12345678901234567890123456789012"; };
  const results = await Promise.all([first.readThrough("a", compute, short), second.readThrough("a", compute, short)]);
  assert.equal(calls, 1); assert.equal(results[0].value, results[1].value);
  await first.readThrough("b", compute, short); await first.readThrough("c", compute, short);
  await second.readThrough("a", compute, short); assert.equal(calls, 4, "oldest payload must be evicted by the namespace budget");
  await second.invalidate(["payments"]); await first.readThrough("a", compute, short); assert.equal(calls, 5);
  await new Promise(resolve => setTimeout(resolve, 1050)); await first.readThrough("a", compute, short); assert.equal(calls, 6);
  // Only this test's random namespace is touched. No FLUSHDB, CONFIG or scans.
});
