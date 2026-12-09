// Change-invalidated cache for the per-request user and role-policy lookups
// (src/realtime/authCache.js). Uses the in-memory replica set so the MongoDB
// change stream runs, and counts the driver's `find` commands to prove which
// requests reach the database.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";

let ctx;
let realtime;
let User;
let RolePermission;
let authCache;
const finds = [];

const BUSINESS = "Cache Rentals";
const ROLE = "FINANCE_EXECUTIVE";
const KEY = "page.paymentsHistory.view";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(25);
  }
  return false;
};
const findsOn = (collection) => finds.filter((name) => name === collection).length;
const resetFinds = () => finds.splice(0, finds.length);

before(async () => {
  ctx = await startTestApp({}, { monitorCommands: true });
  realtime = await import("../src/realtime/changeFeed.js");
  authCache = await import("../src/realtime/authCache.js");
  ({ default: User } = await import("../src/models/user.model.js"));
  ({ default: RolePermission } = await import("../src/models/rolePermission.model.js"));
  ctx.mongoose.connection.getClient().on("commandStarted", (event) => {
    if (event.commandName === "find") finds.push(event.command.find);
  });
  realtime.startRealtime(ctx.server);
  assert.ok(await waitFor(() => realtime.isChangeStreamActive()), "change stream did not start");
});

after(async () => {
  await realtime.stopRealtime();
  await ctx.stop();
});

async function financeUser() {
  const account = await createUserAndLogin(ctx.base, { role: ROLE, businessName: BUSINESS });
  await RolePermission.collection.updateOne(
    { businessName: BUSINESS, role: ROLE },
    { $set: { permissions: { [KEY]: true }, updatedBy: User.base.Types.ObjectId.createFromHexString(account.user.id) } },
    { upsert: true },
  );
  await settle();
  return account;
}

// Login and the policy upsert produce change events that clear the cache;
// wait until they have all arrived (no invalidation for 400 ms).
async function settle() {
  let last = realtime.getGeneration();
  let quietSince = Date.now();
  while (Date.now() - quietSince < 400) {
    await sleep(25);
    const now = realtime.getGeneration();
    if (now !== last) {
      last = now;
      quietSince = Date.now();
    }
  }
}

test("repeat requests skip the user and role-policy lookups and return identical results", async () => {
  const { token } = await financeUser();
  const api = client(ctx.base, token);

  resetFinds();
  const first = await api("GET", "/auth/permissions/me");
  assert.equal(first.status, 200);
  assert.equal(first.json.data.effectivePermissions[KEY], true);
  assert.equal(findsOn("users"), 1);
  assert.equal(findsOn("rolepermissions"), 1);

  resetFinds();
  const second = await api("GET", "/auth/permissions/me");
  assert.equal(second.status, 200);
  assert.deepEqual(second.json, first.json);
  assert.equal(findsOn("users"), 0, "user lookup must come from the cache");
  assert.equal(findsOn("rolepermissions"), 0, "role policy must come from the cache");
});

test("a suspended account is refused as soon as the change stream reports it", async () => {
  const { token, user } = await financeUser();
  const api = client(ctx.base, token);
  assert.equal((await api("GET", "/auth/permissions/me")).status, 200);

  // Written outside the API, as the mobile backend would.
  await User.collection.updateOne(
    { _id: User.base.Types.ObjectId.createFromHexString(user.id) },
    { $set: { accountStatus: "SUSPENDED" } },
  );
  assert.ok(
    await waitFor(async () => (await api("GET", "/auth/permissions/me")).status === 403, 3000),
    "suspended account kept access through the cache",
  );
});

test("a role-policy change made outside the API is applied on the next request", async () => {
  const { token } = await financeUser();
  const api = client(ctx.base, token);
  assert.equal((await api("GET", "/auth/permissions/me")).json.data.effectivePermissions[KEY], true);

  await RolePermission.collection.updateOne(
    { businessName: BUSINESS, role: ROLE },
    // Keys contain dots, so replace the whole map as the API does.
    { $set: { permissions: { [KEY]: false } } },
  );
  assert.ok(
    await waitFor(
      async () => (await api("GET", "/auth/permissions/me")).json.data?.effectivePermissions?.[KEY] === false,
      3000,
    ),
    "revoked permission was still served from the cache",
  );
});

test("changes to unrelated collections keep cached accounts", async () => {
  const { token } = await financeUser();
  const api = client(ctx.base, token);
  await api("GET", "/auth/permissions/me");

  const generation = realtime.getGeneration();
  await ctx.mongoose.connection.collection("bookings").insertOne({ isDeleted: false, note: "cache probe" });
  assert.ok(await waitFor(() => realtime.getGeneration() > generation, 3000), "booking change not seen");

  resetFinds();
  assert.equal((await api("GET", "/auth/permissions/me")).status, 200);
  assert.equal(findsOn("users"), 0);
});

test("each request gets its own document, equal to findById, that saves without losing hidden fields", async () => {
  const { user } = await financeUser();
  const id = user.id;
  const fresh = await User.findById(id);

  const a = await authCache.findUserById(User, id);
  const b = await authCache.findUserById(User, id);
  assert.notEqual(a, b);
  assert.deepEqual(a.toObject(), fresh.toObject());
  assert.equal(a.isSelected("password"), false);
  assert.equal(a.isSelected("refreshToken"), false);

  a.fullName = "Changed Only Here";
  assert.equal(b.fullName, fresh.fullName, "mutations must not leak between requests");

  await a.save();
  const stored = await User.collection.findOne({ _id: a._id });
  assert.equal(stored.fullName, "Changed Only Here");
  assert.ok(stored.password, "saving a cached user must not drop the password hash");

  assert.equal(await authCache.findUserById(User, new User.base.Types.ObjectId()), null);
});

test("with the cache switched off every request reads the database", async () => {
  const { token } = await financeUser();
  const api = client(ctx.base, token);
  process.env.AUTH_CACHE = "off";
  try {
    await api("GET", "/auth/permissions/me");
    resetFinds();
    await api("GET", "/auth/permissions/me");
    assert.equal(findsOn("users"), 1);
    assert.equal(findsOn("rolepermissions"), 1);
  } finally {
    delete process.env.AUTH_CACHE;
  }
});
