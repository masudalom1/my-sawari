import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client } from "./helpers/harness.mjs";

test("mounted health routes retain CORS/security, skip API quota and follow MongoDB connection state", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const origin = ctx.base.slice(0, -"/api/v1".length);
  for (const path of ["/health/live", "/health/ready"]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("ratelimit"), null);
    assert.equal(response.headers.get("ratelimit-policy"), null);
    assert.deepEqual(Object.keys(await response.json()), ["status"]);
  }
  const denied = await fetch(origin + "/health/ready", { headers: { Origin: "https://untrusted.invalid" } });
  assert.equal(denied.status, 403); assert.equal(denied.headers.get("access-control-allow-origin"), null);
  assert.equal((await client(ctx.base)("GET", "/dashboard/stats")).status, 401);
  await ctx.mongoose.disconnect();
  assert.equal((await fetch(origin + "/health/ready")).status, 503);
  assert.equal((await fetch(origin + "/health/live")).status, 200);
});

test("trustedBrowserOrigin normalizes trailing slashes and quotes while background warm queue serializes work", async () => {
  const { trustedBrowserOrigin } = await import("../src/utils/requestLogging.js");
  const { enqueueWarmTask, clearWarmQueue } = await import("../src/utils/backgroundWarmQueue.js");
  const prevUrl = process.env.CLIENT_URL;
  process.env.CLIENT_URL = ' "https://dashboard-my-sawari.vercel.app/" , http://localhost:3000 ';
  try {
    assert.equal(trustedBrowserOrigin("https://dashboard-my-sawari.vercel.app"), true);
    assert.equal(trustedBrowserOrigin("http://localhost:3000"), true);
    assert.equal(trustedBrowserOrigin("https://evil.invalid"), false);
  } finally {
    if (prevUrl === undefined) delete process.env.CLIENT_URL;
    else process.env.CLIENT_URL = prevUrl;
  }

  clearWarmQueue();
  const trace = [];
  let maxConcurrent = 0;
  let active = 0;
  const makeTask = (id) => async () => {
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    trace.push(`start:${id}`);
    await new Promise((r) => setTimeout(r, 15));
    trace.push(`end:${id}`);
    active -= 1;
  };
  assert.equal(enqueueWarmTask("job-a", makeTask("a"), { delayMs: 5 }), true);
  assert.equal(enqueueWarmTask("job-a", makeTask("dup"), { delayMs: 5 }), false);
  assert.equal(enqueueWarmTask("job-b", makeTask("b"), { delayMs: 5 }), true);
  for (let i = 0; i < 40 && trace.length < 4; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(trace, ["start:a", "end:a", "start:b", "end:b"]);
  clearWarmQueue();
});
