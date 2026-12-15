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
