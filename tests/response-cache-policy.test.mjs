import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startTestApp } from "./helpers/harness.mjs";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
test("response cache versions, memory bounds and topic isolation preserve fresh reads", async t => {
  const ctx = await startTestApp(); const live = await import("../src/realtime/changeFeed.js"), cache = await import("../src/realtime/responseCache.js");
  t.after(async () => { await live.stopRealtime(); await ctx.stop(); });
  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true); await wait(300);
  const policy = { maxAgeMs: 15000, topics: ["vehicles", "permissions"] }; let calls = 0;
  const read = () => cache.cachedValue("catalog:test-user-company", async () => ({ version: ++calls }), policy);
  assert.deepEqual(await read(), await read()); assert.equal(calls, 1);
  live.markChanged(["expenses"]); await read(); assert.equal(calls, 1);
  live.markChanged(["vehicles"]); await read(); assert.equal(calls, 2);
  live.markChanged(["permissions"]); await read(); assert.equal(calls, 3);
  await t.test("default HTTP keys isolate verified identity, role and tenant; anonymous responses bypass caching", () => {
    const middleware = cache.cacheResponse({ maxAgeMs: 15000 }); let computes = 0;
    const request = user => {
      const res = new EventEmitter(); res.headers = {}; res.statusCode = 200;
      res.set = (key, value) => { res.headers[key] = value; return res; };
      res.type = () => res; res.send = value => { res.body = value; return res; }; res.json = value => res.send(value);
      middleware({ method: "GET", originalUrl: "/private?q=filter", user }, res, () => res.json({ success: true, value: ++computes }));
      assert.equal(res.headers["Cache-Control"], "private, no-store"); return res;
    };
    const user = { _id: "user-1", businessName: "business-1", role: "ADMIN" };
    request(user); assert.equal(request(user).headers["X-Dashboard-Cache"], "hit"); assert.equal(computes, 1);
    for (const patch of [{ _id: "user-2" }, { businessName: "business-2" }, { role: "FINANCE_EXECUTIVE" }]) assert.equal(request({ ...user, ...patch }).headers["X-Dashboard-Cache"], "miss");
    request(null); request(null); assert.equal(computes, 6);
  });
  await t.test("invalidation detaches pre-write work and cannot remove or overwrite the new flight", async () => {
    let finishOld, finishNew, newCalls = 0;
    const old = cache.cachedValue("race", () => new Promise(resolve => { finishOld = resolve; }), policy);
    live.markChanged(["vehicles"]);
    const fresh = cache.cachedValue("race", () => { newCalls++; return new Promise(resolve => { finishNew = resolve; }); }, policy);
    const joined = cache.cachedValue("race", () => { throw new Error("must join current flight"); }, policy);
    finishOld("old"); await old;
    finishNew("fresh"); assert.equal(await fresh, "fresh"); assert.equal(await joined, "fresh"); assert.equal(newCalls, 1);
    assert.equal(await cache.cachedValue("race", () => { throw new Error("must hit fresh value"); }, policy), "fresh");
  });
  await t.test("failed flights evict, expiration revalidates and disabled caching never reuses", async () => {
    await assert.rejects(cache.cachedValue("failed", async () => { throw new Error("fixture"); }, policy));
    assert.equal(await cache.cachedValue("failed", async () => "retry", policy), "retry");
    const now = Date.now(); t.mock.method(Date, "now", () => now + 16000);
    await read(); assert.equal(calls, 4); t.mock.restoreAll();
    process.env.DASHBOARD_CACHE = "off"; await read(); await read(); assert.equal(calls, 6); delete process.env.DASHBOARD_CACHE;
  });
  await t.test("Map values are measured and bounded across all entries, with oversize values excluded", async () => {
    live.markChanged(["vehicles"]);
    for (let i = 0; i < 5; i++) await cache.cachedValue(`memory-${i}`, async () => new Map([["payload", "x".repeat(16 * 1024 * 1024)]]), policy);
    const stats = cache.getResponseCacheStats(); assert.ok(stats.bytes <= stats.maxBytes); assert.ok(stats.entries < 5);
    let big = 0;
    for (let i = 0; i < 2; i++) await cache.cachedValue("oversize", async () => { big++; return "x".repeat(26 * 1024 * 1024); }, policy);
    assert.equal(big, 2);
  });
});
