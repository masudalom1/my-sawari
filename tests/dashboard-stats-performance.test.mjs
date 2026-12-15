import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("Stats preserves lifecycle results while independent database reads overlap", async t => {
  const ctx = await startTestApp();
  t.after(() => ctx.stop());
  const admin = await createUserAndLogin(ctx.base);
  const api = client(ctx.base, admin.token);
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: Handover } = await import("../src/models/handover.model.js");
  const { getDashboardStats } = await import("../src/controllers/dashboard.controller.js");
  const id = () => new ctx.mongoose.Types.ObjectId();
  const free = id(), service = id(), rented = id(), exchanged = id(), returned = id(), removed = id();
  await Vehicle.collection.insertMany([
    { _id: free, vehicleName: "Car", category: "car", isDeleted: false },
    { _id: service, vehicleName: "Bike", category: "bike", status: "maintenance", maintenance: { reason: "Service" }, isDeleted: false },
    ...[rented, exchanged, returned].map(_id => ({ _id, category: "car", isDeleted: false })),
    { _id: removed, category: "car", isDeleted: true },
  ]);
  const active = id(), done = id(), cancelled = id(), stale = id();
  const now = Date.now();
  await Booking.collection.insertMany([
    { _id: active, vehicleId: rented, status: "active", isDeleted: false, fromDate: new Date(now - 86400000), toDate: new Date(now + 86400000), pickupTime: "08:00", dropTime: "20:00" },
    { _id: done, vehicleId: returned, status: "completed", isDeleted: false, fromDate: new Date(now - 86400000), toDate: new Date(now + 86400000) },
    { _id: cancelled, vehicleId: free, status: "cancelled", isDeleted: false },
    { _id: stale, vehicleId: rented, status: "active", isDeleted: false, fromDate: new Date(now - 10 * 86400000), toDate: new Date(now - 8 * 86400000) },
  ]);
  await Handover.collection.insertMany([
    { _id: id(), bookingId: active, isDeleted: false, handoverStatus: "active", createdAt: new Date(now), vehicle: { vehicleId: rented }, vehicleHistory: [{ changedAt: new Date(now - 1000), newVehicle: { vehicleId: exchanged } }] },
    { _id: id(), bookingId: done, isDeleted: false, handoverStatus: "returned", returnDetails: { returnedAt: new Date(now - 1000) } },
    { _id: id(), bookingId: cancelled, isDeleted: false, handoverStatus: "active", vehicle: { vehicleId: free } },
  ]);
  const response = await api("GET", "/dashboard/stats");
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.stats, { totalVehicles: 5, bookedToday: 2, unbookedToday: 3, onRentToday: 1, maintenanceToday: 1 });
  assert.deepEqual(new Set(response.json.vehicleIds.unbooked), new Set([free, rented, returned].map(String)));
  assert.equal(response.json.diagnostics.staleActiveBookings, 1);
  assert.equal(response.json.serviceDetails[String(service)].reason, "Service");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal((await client(ctx.base)("GET", "/dashboard/stats")).status, 401);
  assert.equal((await api("GET", "/dashboard/stats?date=invalid")).status, 400);

  // Delay real isolated DB queries equally to expose dependency scheduling.
  // The assertion checks overlap, not a wall-clock budget on the host HDD.
  const originalExec = ctx.mongoose.Query.prototype.exec;
  const events = [];
  t.mock.method(ctx.mongoose.Query.prototype, "exec", async function (...args) {
    const key = `${this.model.modelName}:${this.op}`;
    events.push({ key, phase: "start" });
    await new Promise(resolve => setTimeout(resolve, 30));
    const value = await originalExec.apply(this, args);
    events.push({ key, phase: "finish" });
    return value;
  });
  const res = new EventEmitter(); res.status = code => { res.statusCode = code; return res; }; res.json = body => { res.body = body; return res; };
  await getDashboardStats({ query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.stats, response.json.stats);
  const firstFinished = events.findIndex(event => event.phase === "finish");
  const initial = events.slice(0, firstFinished).map(event => event.key).sort();
  assert.deepEqual(initial, ["Booking:countDocuments", "Handover:find", "Vehicle:find"]);
  assert.equal(events.filter(event => event.phase === "start").length, 6, "no extra queries introduced");
});
