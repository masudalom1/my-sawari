import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The Home and Revenue full-history imports are reused until a collection they
// read changes. Writes elsewhere must not drop them; writes to their own
// collections (API, change stream, or another backend writing the same DB) must.
test("full-history imports are invalidated only by the collections they read", async (t) => {
  const ctx = await startTestApp();
  const live = await import("../src/realtime/changeFeed.js");
  t.after(async () => { await live.stopRealtime(); await ctx.stop(); });
  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await wait(25);
  assert.equal(live.isChangeStreamActive(), true);
  await wait(300);

  const { token, user } = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, token);
  const cacheState = async (path) => {
    const result = await api("GET", path);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    return result.headers.get("x-dashboard-cache");
  };

  const { default: PaymentHistory } = await import("../src/models/paymentHistory.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const oid = () => new ctx.mongoose.Types.ObjectId();
  const owner = new ctx.mongoose.Types.ObjectId(user.id);
  const vehicleId = oid();
  await Vehicle.collection.insertOne({ _id: vehicleId, company: owner, vehicleName: "Cache fixture", vehicleNumber: "KA01CF0001", isDeleted: false, payments: [] });
  await PaymentHistory.collection.insertOne({ _id: oid(), company: owner, type: "booking", amount: 500, paymentMethod: "cash", createdAt: new Date("2026-10-20T06:00:00Z"),
    vehicle: { vehicleId, vehicleName: "Cache fixture", vehicleNumber: "KA01CF0001" }, customer: { fullName: "Cache fixture" }, booking: { bookingAmount: 500 } });
  await wait(400);

  for (const [path, own] of [
    ["/dashboard/bookings/import", ["bookings", "handovers", "vehicles", "permissions"]],
    ["/dashboard/payments/import?view=revenue", ["payments", "vehicles", "permissions"]],
  ]) {
    await t.test(`${path} survives unrelated writes`, async () => {
      assert.equal(await cacheState(path), "miss");
      assert.equal(await cacheState(path), "hit");
      for (const topic of ["expenses", "users", "serviceTasks", "memberships", "extensions", "returns", "maintenances"].filter((name) => !own.includes(name))) {
        live.markChanged([topic]);
        assert.equal(await cacheState(path), "hit", `${topic} must not drop ${path}`);
      }
    });
    for (const topic of own) {
      await t.test(`${path} is re-read after a ${topic} change`, async () => {
        await cacheState(path);
        assert.equal(await cacheState(path), "hit");
        live.markChanged([topic]);
        assert.equal(await cacheState(path), "miss");
      });
    }
  }

  await t.test("a direct database write (e.g. from the mobile backend) drops the payment import", async () => {
    const path = "/dashboard/payments/import?view=revenue";
    await cacheState(path);
    const before = await api("GET", path);
    assert.equal(before.headers.get("x-dashboard-cache"), "hit");
    await PaymentHistory.collection.insertOne({ _id: oid(), company: owner, type: "booking", amount: 700, paymentMethod: "cash", createdAt: new Date("2026-10-21T06:00:00Z"),
      vehicle: { vehicleId, vehicleName: "Cache fixture", vehicleNumber: "KA01CF0001" }, customer: { fullName: "Cache fixture 2" }, booking: { bookingAmount: 700 } });
    let after;
    for (let i = 0; i < 40; i++) {
      await wait(50);
      after = await api("GET", path);
      if (after.headers.get("x-dashboard-cache") === "miss") break;
    }
    assert.equal(after.headers.get("x-dashboard-cache"), "miss");
    assert.equal(after.json.count, before.json.count + 1);
  });
});
