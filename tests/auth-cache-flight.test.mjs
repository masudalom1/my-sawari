import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestApp, createUserAndLogin } from "./helpers/harness.mjs";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test("concurrent cold auth reads share work while returning independent user documents and policies", async t => {
  const ctx = await startTestApp({}, { monitorCommands: true });
  const realtime = await import("../src/realtime/changeFeed.js");
  t.after(async () => { await realtime.stopRealtime(); await ctx.stop(); });
  const { user } = await createUserAndLogin(ctx.base);
  const { default: User } = await import("../src/models/user.model.js");
  const cache = await import("../src/realtime/authCache.js");
  realtime.startRealtime(ctx.server);
  for (let i = 0; !realtime.isChangeStreamActive() && i < 200; i++) await sleep(25);
  assert.equal(realtime.isChangeStreamActive(), true);
  await sleep(500);
  cache.invalidateAuthCache();
  let queries = 0, policyQueries = 0;
  const observed = event => { if (event.commandName === "find" && event.command.find === "users") queries++; };
  ctx.mongoose.connection.getClient().on("commandStarted", observed);
  // Equal artificial latency on every isolated DB read keeps the cold cohort
  // overlapping deterministically; no production latency claim is derived.
  const model = { schema: User.schema, hydrate: User.hydrate.bind(User), findById(id) {
    return { async lean() { await sleep(40); return User.findById(id).lean(); } };
  } };
  const start = performance.now();
  const users = await Promise.all(Array.from({ length: 32 }, () => cache.findUserById(model, user.id)));
  const userWallMs = performance.now() - start;
  const policies = await Promise.all(Array.from({ length: 32 }, () => cache.findRolePolicy("Flight", "ADMIN", async () => {
    policyQueries++; await sleep(40); return { permissions: { read: true } };
  })));
  const expected = Number(process.env.PERF_AUTH_EXPECT_FLIGHTS || 1);
  assert.equal(queries, expected); assert.equal(policyQueries, expected);
  assert.equal(new Set(users).size, 32);
  assert.equal(new Set(policies).size, 32);
  users[0].fullName = "Local mutation"; policies[0].permissions.read = false;
  assert.notEqual(users[1].fullName, "Local mutation");
  assert.equal(policies[1].permissions.read, true);
  const measurement = { fixture: "isolated MongoMemoryReplSet, 32 cold concurrent consumers, 40ms artificial lookup delay", userFindCommands: queries, policyLoaderCalls: policyQueries, userWallMs, consumers: 32, caveat: "Query count benchmark; artificial delay and isolated database, not deployed latency." };
  if (process.env.PERF_AUTH_FLIGHT_OUT) fs.writeFileSync(process.env.PERF_AUTH_FLIGHT_OUT, JSON.stringify(measurement, null, 2));
  console.log(JSON.stringify(measurement));
  ctx.mongoose.connection.getClient().off("commandStarted", observed);
  await t.test("policy invalidation detaches an old flight and cannot overwrite the fresh policy", async () => {
    cache.invalidateAuthCache();
    let finish;
    const old = cache.findRolePolicy("Flight", "ADMIN", () => new Promise(resolve => { finish = resolve; }));
    await Promise.resolve(); await Promise.resolve();
    cache.invalidateAuthCache();
    const fresh = await cache.findRolePolicy("Flight", "ADMIN", async () => ({ permissions: { read: false } }));
    finish({ permissions: { read: true } }); await old;
    const next = await cache.findRolePolicy("Flight", "ADMIN", () => { throw new Error("should be cached"); });
    assert.deepEqual(next, fresh); assert.equal(next.permissions.read, false);
  });
  await t.test("failed flights are evicted, and businesses never share a policy", async () => {
    cache.invalidateAuthCache();
    let attempts = 0;
    const failing = async () => { attempts++; await sleep(10); throw new Error("fixture unavailable"); };
    const failed = await Promise.allSettled([cache.findRolePolicy("Flight", "ADMIN", failing), cache.findRolePolicy("Flight", "ADMIN", failing)]);
    assert.ok(failed.every(result => result.status === "rejected")); assert.equal(attempts, 1);
    const a = await cache.findRolePolicy("Flight", "ADMIN", async () => ({ owner: "A" }));
    const b = await cache.findRolePolicy("Other", "ADMIN", async () => ({ owner: "B" }));
    assert.equal(a.owner, "A"); assert.equal(b.owner, "B");
  });
});
