import { test } from "node:test";
import assert from "node:assert/strict";
import { createBackgroundSnapshot } from "../src/realtime/backgroundSnapshot.js";

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function fixture(build, options = {}) {
  let clock = 0, enabled = true;
  const timers = new Map(); let sequence = 0;
  const snapshot = createBackgroundSnapshot({ build, enabled: () => enabled, now: () => clock,
    maxAgeMs: 1000, cooldownMs: 100, schedule(fn, delay) { const id = ++sequence; timers.set(id, { fn, at: clock + delay }); return id; },
    cancel(id) { timers.delete(id); }, ...options });
  return { snapshot, timers, disable: () => { enabled = false; },
    advance(ms) { clock += ms; for (const [id, timer] of timers) if (timer.at <= clock) { timers.delete(id); timer.fn(); } } };
}

test("cold snapshot reads are synchronous misses; concurrent warmers share one build", async () => {
  const gate = deferred(); let calls = 0;
  const { snapshot } = fixture(() => { calls++; return gate.promise; });
  assert.equal(snapshot.peek(), null);
  const flights = Array.from({ length: 40 }, () => snapshot.warm());
  await Promise.resolve(); assert.equal(calls, 1); assert.equal(snapshot.peek(), null);
  gate.resolve({ amount: 123 });
  for (const result of await Promise.all(flights)) assert.equal(result.amount, 123);
  assert.equal(snapshot.peek().amount, 123); assert.equal(snapshot.stats().builds, 1);
});

test("invalidations across many versions keep one build lock, discard stale results and queue one replacement", async () => {
  const old = deferred(); let calls = 0;
  const ctx = fixture(() => ++calls === 1 ? old.promise : { version: 2 });
  const first = ctx.snapshot.warm({ autoRewarm: true }); await Promise.resolve();
  for (let i = 0; i < 50; i++) { ctx.snapshot.invalidate(); ctx.snapshot.warm(); }
  assert.equal(ctx.snapshot.peek(), null); assert.equal(calls, 1); assert.equal(ctx.timers.size, 0);
  old.resolve({ version: 1 }); assert.equal(await first, null);
  assert.equal(ctx.snapshot.stats().discarded, 1); assert.equal(ctx.timers.size, 1);
  ctx.advance(99); assert.equal(calls, 1);
  ctx.advance(1); await ctx.snapshot.warm();
  assert.equal(calls, 2); assert.equal(ctx.snapshot.peek().version, 2); assert.equal(ctx.timers.size, 0);
});

test("committed writes immediately retire cached values, and expiry never serves stale financial data", async () => {
  let calls = 0; const ctx = fixture(() => ({ value: ++calls }));
  await ctx.snapshot.warm(); ctx.snapshot.invalidate(); assert.equal(ctx.snapshot.peek(), null);
  ctx.advance(100); await ctx.snapshot.warm(); assert.equal(ctx.snapshot.peek().value, 2);
  ctx.advance(1000); assert.equal(ctx.snapshot.peek(), null);
  await ctx.snapshot.warm(); assert.equal(ctx.snapshot.peek().value, 3);
});

test("stream loss discards pending values and bypasses warming; close cancels queued work", async () => {
  const gate = deferred(); const ctx = fixture(() => gate.promise);
  const first = ctx.snapshot.warm({ autoRewarm: true }); ctx.snapshot.invalidate(); ctx.disable();
  gate.resolve({ private: true }); assert.equal(await first, null);
  assert.equal(ctx.snapshot.peek(), null); assert.equal(await ctx.snapshot.warm(), null); assert.equal(ctx.timers.size, 0);
  const active = fixture(() => ({})); await active.snapshot.warm({ autoRewarm: true }); active.snapshot.peek(); active.snapshot.invalidate();
  assert.equal(active.timers.size, 1); active.snapshot.close(); assert.equal(active.timers.size, 0);
  assert.equal(await active.snapshot.warm(), null);
});

test("startup warming does not keep rebuilding an unused report after unrelated visits", async () => {
  let calls = 0; const ctx = fixture(() => ({ value: ++calls }), { maxIdleMs: 1000 });
  await ctx.snapshot.warm({ autoRewarm: true }); ctx.snapshot.invalidate();
  assert.equal(ctx.timers.size, 0, "no booking-sheet demand since startup");
  ctx.snapshot.peek(); ctx.snapshot.invalidate(); assert.equal(ctx.timers.size, 1);
  ctx.advance(100); await ctx.snapshot.warm(); assert.equal(calls, 2);
  ctx.advance(1001); ctx.snapshot.invalidate(); assert.equal(ctx.timers.size, 0, "idle reports stop prewarming");
});

test("failed or oversize builds cannot loop or stampede; later requests can retry", async () => {
  let calls = 0;
  const ctx = fixture(() => { if (++calls === 1) throw new Error("fixture source unavailable"); return { ok: true }; });
  await assert.rejects(ctx.snapshot.warm());
  for (let i = 0; i < 20; i++) assert.equal(await ctx.snapshot.warm(), null);
  assert.equal(calls, 1); ctx.advance(100); await ctx.snapshot.warm(); assert.equal(ctx.snapshot.peek().ok, true);
  let bigCalls = 0; const big = fixture(() => { bigCalls++; return "x".repeat(1000); }, { maxBytes: 10 });
  assert.equal(await big.snapshot.warm(), null);
  for (let i = 0; i < 20; i++) await big.snapshot.warm();
  assert.equal(bigCalls, 1); assert.equal(big.snapshot.peek(), null);
});
