import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";

test("Home windows preserve rental lifecycle, availability hints, historical search and legacy live API", async t => {
  const ctx = await startTestApp();
  t.after(() => ctx.stop());
  const admin = await createUserAndLogin(ctx.base), api = client(ctx.base, admin.token);
  const { default: Booking } = await import("../src/models/booking.model.js");
  const { default: Handover } = await import("../src/models/handover.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const id = () => new ctx.mongoose.Types.ObjectId();
  const a = id(), b = id(), c = id();
  await Vehicle.collection.insertMany([a, b, c].map(_id => ({ _id, vehicleName: "Fixture", isDeleted: false })));
  const extension = id(), returned = id(), early = id(), cancelled = id(), deleted = id(), future = id(), stale = id();
  const old = new Date("2025-01-01T00:00:00Z");
  const farFuture = new Date(Date.now() + 500 * 86400000);
  const booking = (_id, status, extra = {}) => ({ _id, vehicleId: a, customerName: "Fixture customer", mobileNumber: "9876543210",
    isDeleted: false, status, fromDate: old, toDate: new Date("2025-01-03T00:00:00Z"), pickupTime: "08:00", dropTime: "08:00",
    updatedAt: old, payment: { bookingAmountPaid: 1200 }, ...extra });
  await Booking.collection.insertMany([
    booking(extension, "active", { customerName: "Literal .* customer" }), booking(returned, "completed"),
    booking(early, "active", { fromDate: new Date("2025-06-01"), toDate: new Date("2025-06-03") }),
    booking(cancelled, "cancelled"), booking(deleted, "active", { isDeleted: true }),
    booking(future, "confirmed", { vehicleId: c, fromDate: farFuture, toDate: new Date(+farFuture + 86400000),
      alternateMobileNumber: "+91 87654 32109" }), booking(stale, "confirmed"),
  ]);
  const walkIn = id(), returnedWalkIn = id(), deletedWalkIn = id();
  const handover = (_id, bookingId, extra = {}) => ({ _id, bookingId, isDeleted: false, handoverStatus: "active",
    vehicle: { vehicleId: a }, customer: { fullName: "Walk-in fixture", mobileNumber: "9876543210" },
    createdAt: new Date("2025-01-01T10:00:00Z"), updatedAt: old,
    trip: { pickupDateTime: new Date("2025-01-01T10:00:00Z"), dropDateTime: new Date("2025-01-03T10:00:00Z") }, ...extra });
  await Handover.collection.insertMany([
    handover(id(), extension, { trip: { dropDateTime: new Date("2025-03-15T10:00:00Z") },
      vehicleHistory: [{ changedAt: new Date("2025-02-15"), oldVehicle: { vehicleId: a }, newVehicle: { vehicleId: b } }] }),
    handover(id(), returned, { handoverStatus: "returned", returnDetails: { returnedAt: new Date("2025-04-10T10:00:00Z") } }),
    handover(id(), early, { createdAt: new Date("2025-03-02T10:00:00Z"), trip: { dropDateTime: new Date("2025-03-20T10:00:00Z") } }),
    handover(walkIn, null), handover(returnedWalkIn, null, { handoverStatus: "returned", returnDetails: { returnedAt: new Date("2025-03-10T10:00:00Z") } }),
    handover(deletedWalkIn, null, { isDeleted: true }),
  ]);
  const request = query => api("GET", `/dashboard/bookings/timeline?${new URLSearchParams(query)}`);
  const ids = response => new Set(response.json.bookings.map(b => String(b._id)));

  await t.test("range includes extended, actual-return and early-handover windows with exchanges", async () => {
    const march = await request({ scope: "range", from: "2025-03-01", to: "2025-04-01" });
    assert.equal(march.status, 200);
    for (const key of [extension, returned, early, walkIn, returnedWalkIn]) assert.ok(ids(march).has(String(key)), String(key));
    for (const key of [cancelled, deleted, future, deletedWalkIn]) assert.equal(ids(march).has(String(key)), false);
    const extended = march.json.bookings.find(b => b._id === String(extension));
    assert.equal(extended.returnDateTime, "2025-03-15T10:00:00.000Z");
    assert.equal(extended.vehicleHistory[0].toVehicle.vehicleId, String(b));
    assert.equal(extended.bookingAmount, 1200);
    const april = await request({ scope: "range", from: "2025-04-01", to: "2025-05-01" });
    assert.ok(ids(april).has(String(returned)));
    assert.equal(april.headers.get("cache-control"), "private, no-store");
  });

  await t.test("on-demand availability contains all unresolved future/past conflicts and no returned history", async () => {
    const result = await request({ scope: "availability", view: "home" });
    assert.equal(result.status, 200);
    assert.equal(result.json.scope, "availability");
    assert.deepEqual(ids(result), new Set([extension, early, future, stale, walkIn].map(String)));
    assert.equal(result.json.bookings.some(b => b.payment), false, "only the displayed booking amount is projected");
    // The form snapshot is a fresh read, not a Redis/memory availability verdict.
    await Booking.collection.updateOne({ _id: future }, { $set: { status: "cancelled" } });
    assert.equal(ids(await request({ scope: "availability", view: "home" })).has(String(future)), false);
    await Booking.collection.updateOne({ _id: future }, { $set: { status: "confirmed" } });
  });

  await t.test("legacy live clients retain all future bookings; Home bounds future reads", async () => {
    assert.ok(ids(await request({ scope: "live" })).has(String(future)));
    assert.equal(ids(await request({ scope: "live", view: "home" })).has(String(future)), false);
    assert.ok(ids(await request({ scope: "live", view: "home" })).has(String(extension)));
  });

  await t.test("historical search returns only matching vehicle ids and treats regex text literally", async () => {
    const literal = await request({ scope: "search", search: ".*" });
    assert.equal(literal.status, 200);
    assert.deepEqual(new Set(literal.json.matchedVehicleIds), new Set([a, b].map(String)));
    assert.deepEqual(literal.json.bookings, []);
    const phone = await request({ scope: "search", search: "0091 87654 32109" });
    assert.deepEqual(phone.json.matchedVehicleIds, [String(c)]);
    assert.equal((await request({ scope: "search", search: "" })).status, 400);
  });

  await t.test("historical booking-form suggestions remain available without importing booking documents", async () => {
    const result = await request({ scope: "customers" });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.bookings, []);
    assert.ok(result.json.customerSuggestions.some(customer => customer.phone === "9876543210"));
    assert.ok(result.json.customerSuggestions.length <= 100);
    assert.equal(result.json.customerSuggestions.some(customer => "fromDate" in customer || "payment" in customer), false);
  });

  await t.test("protected reads and bounded range validation still fail closed", async () => {
    assert.equal((await client(ctx.base)("GET", "/dashboard/bookings/timeline?scope=availability")).status, 401);
    assert.equal((await request({ scope: "range", from: "invalid", to: "2025-04-01" })).status, 400);
    assert.equal((await request({ scope: "range", from: "2020-01-01", to: "2026-01-01" })).status, 400);
  });
});
