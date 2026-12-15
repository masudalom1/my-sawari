import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Includes cold module imports and replica-set startup on Windows, not an API
// latency budget. Assertions below still check every hit/retirement/response.
test("resource read caches require authorization and retire only affected display snapshots", { timeout: 300_000 }, async t => {
  const ctx = await startTestApp({ DASHBOARD_CACHE: "on" });
  const live = await import("../src/realtime/changeFeed.js");
  t.after(async () => { await live.stopRealtime(); await ctx.stop(); });
  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true);
  const { token, user } = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, token);
  await wait(400);
  const read = async path => {
    const result = await api("GET", path);
    assert.equal(result.status, 200, `${path}: ${result.json.message || "read failed"}`);
    assert.match(result.headers.get("cache-control"), /\bno-store\b/);
    return result;
  };
  for (const [path, own, unrelated] of [
    ["/customers/all", "handovers", "qrTemplates"],
    ["/memberships/summary", "memberships", "expenses"],
    ["/expenses?limit=1", "expenses", "bookings"],
    ["/vehicles/fleet-manager", "vehicles", "qrTemplates"],
    ["/handover/list?module=activeRentals&view=tracking", "handovers", "expenses"],
    ["/qr/templates", "qrTemplates", "vehicles"],
  ]) await t.test(path, async () => {
    assert.equal((await read(path)).headers.get("x-dashboard-cache"), "miss");
    assert.equal((await read(path)).headers.get("x-dashboard-cache"), "hit");
    const anonymous = await client(ctx.base)("GET", path);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers.get("x-dashboard-cache"), null);
    await live.markChanged([unrelated]);
    assert.equal((await read(path)).headers.get("x-dashboard-cache"), "hit", "an unrelated mutation must preserve this resource");
    await live.markChanged([own]);
    assert.equal((await read(path)).headers.get("x-dashboard-cache"), "miss");
  });
  await t.test("external vehicle changes retire cancelled-booking display names and search results", async () => {
    const { default: Vehicle } = await import("../src/models/vehicle.model.js");
    const { default: Booking } = await import("../src/models/booking.model.js");
    const oid = () => new ctx.mongoose.Types.ObjectId();
    const owner = new ctx.mongoose.Types.ObjectId(user.id), vehicleId = oid();
    await Vehicle.collection.insertOne({ _id: vehicleId, company: owner, vehicleName: "Before external edit", vehicleNumber: "KA01CC0001", isDeleted: false });
    await Booking.collection.insertOne({ _id: oid(), company: owner, vehicleId, status: "cancelled", isDeleted: false,
      cancelledAt: new Date(), createdAt: new Date(), cancelledBy: owner, customerName: "Cancelled fixture", payment: {} });
    await wait(400);
    const path = "/bookings/cancelled?limit=20";
    const before = await read(path);
    assert.equal(before.json.data[0].vehicleName, "Before external edit");
    assert.equal((await read(path)).headers.get("x-dashboard-cache"), "hit");
    await Vehicle.collection.updateOne({ _id: vehicleId }, { $set: { vehicleName: "After external edit" } });
    let refreshed;
    for (let i = 0; i < 40; i++) {
      await wait(50); refreshed = await read(path);
      if (refreshed.headers.get("x-dashboard-cache") === "miss") break;
    }
    assert.equal(refreshed.headers.get("x-dashboard-cache"), "miss");
    assert.equal(refreshed.json.data[0].vehicleName, "After external edit");
  });

  await t.test("a warm protected response cannot bypass another business policy, suspension or revocation", async () => {
    const { default: User } = await import("../src/models/user.model.js");
    const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
    const role = "FINANCE_EXECUTIVE", permission = "page.dashboard.view";
    const granted = await createUserAndLogin(ctx.base, { role, businessName: "Granted cache fixture" });
    const denied = await createUserAndLogin(ctx.base, { role, businessName: "Denied cache fixture" });
    const grantedApi = client(ctx.base, granted.token), deniedApi = client(ctx.base, denied.token);
    const grantedId = new ctx.mongoose.Types.ObjectId(granted.user.id);
    for (const [account, allowed] of [[granted, true], [denied, false]]) {
      await RolePermission.collection.updateOne({ businessName: account.user.businessName, role },
        { $set: { permissions: { [permission]: allowed }, updatedBy: new ctx.mongoose.Types.ObjectId(user.id) } }, { upsert: true });
    }
    // Drain duplicate stream/request notices before asserting a stable hit.
    const settle = async () => {
      let stableSince = Date.now(), generation = live.getGeneration();
      const deadline = Date.now() + 10_000;
      while (Date.now() - stableSince < 400 && Date.now() < deadline) {
        await wait(25);
        if (generation !== live.getGeneration()) { generation = live.getGeneration(); stableSince = Date.now(); }
      }
      assert.ok(Date.now() - stableSince >= 400, "fixture change stream did not settle");
    };
    await settle();
    const path = "/dashboard/stats";
    const warm = async () => {
      assert.equal((await grantedApi("GET", path)).status, 200);
      const hit = await grantedApi("GET", path);
      assert.equal(hit.status, 200); assert.equal(hit.headers.get("x-dashboard-cache"), "hit");
      assert.match(hit.headers.get("cache-control"), /\bno-store\b/);
    };
    const refused = async api => {
      const response = await api("GET", path);
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("x-dashboard-cache"), null);
      assert.equal(response.json.success, false);
    };
    await warm();
    await refused(deniedApi);

    await User.collection.updateOne({ _id: grantedId }, { $set: { accountStatus: "SUSPENDED" } });
    await live.markChanged(["users"]); // committed account change, same signed token
    await refused(grantedApi);
    await User.collection.updateOne({ _id: grantedId }, { $set: { accountStatus: "ACTIVE" } });
    await live.markChanged(["users"]);
    await settle();
    await warm();

    await RolePermission.collection.updateOne({ businessName: granted.user.businessName, role },
      { $set: { permissions: { [permission]: false } } });
    await live.markChanged(["permissions"]); // post-commit fence, not a TTL wait
    await refused(grantedApi);

    // Reassigning the same identity must use the destination business's policy.
    await RolePermission.collection.updateOne({ businessName: granted.user.businessName, role },
      { $set: { permissions: { [permission]: true } } });
    await live.markChanged(["permissions"]);
    await settle();
    await warm();
    await User.collection.updateOne({ _id: grantedId }, { $set: { businessName: denied.user.businessName } });
    await live.markChanged(["users", "permissions"]);
    await refused(grantedApi);
  });
});
