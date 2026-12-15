import { test } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, createUserAndLogin, client } from "./helpers/harness.mjs";
import { normalizeData, buildReport } from "../../dashboard-my-sawari/app/features/revenue/engine.js";

test("revenue report matches legacy imports, scopes reads, and invalidates successful snapshots", { timeout: 300000 }, async () => {
  const previousTZ = process.env.TZ;
  process.env.TZ = "Asia/Kolkata";
  const ctx = await startTestApp();
  const live = await import("../src/realtime/changeFeed.js");
  live.startRealtime(ctx.server);
  for (let i = 0; i < 200 && !live.isChangeStreamActive(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(live.isChangeStreamActive(), true);
  try {
    const admin = await createUserAndLogin(ctx.base);
    const get = client(ctx.base, admin.token);
    const { ObjectId } = ctx.mongoose.Types;
    const id = () => new ObjectId();
    const company = new ObjectId(admin.user.id || admin.user._id);
    const [v1, v2, orphan, missing, b1, b2, walk, p1, p2, p3, p4] = Array.from({ length: 11 }, id);
    const db = ctx.mongoose.connection.db;
    const date = value => new Date(value);
    await db.collection("vehicles").insertMany([
      { _id: v1, company, vehicleName: "Parity car", vehicleNumber: "TEST1", vehicleType: "car", pricePerDay: 1999.99,
        status: "available", createdAt: date("2026-09-01"), isDeleted: false, images: [{ url: "https://example.invalid/car.jpg" }], payments: [p1, p2, p3] },
      { _id: v2, company, vehicleName: "Removed bike", vehicleNumber: "TEST2", vehicleType: "bike", pricePerDay: 99.99,
        status: "maintenance", createdAt: date("2026-09-15"), isDeleted: true, payments: [] },
    ]);
    await db.collection("bookings").insertMany([
      { _id: b1, company, vehicleId: v1, bookingCode: "PARITY", customerName: "Parity customer", mobileNumber: "9000000001",
        fromDate: date("2026-10-28T18:30:00Z"), toDate: date("2026-10-29T18:30:00Z"), pickupTime: "11:30 PM", dropTime: "9:30 AM",
        totalDays: 8, status: "confirmed", isDeleted: false, payment: { totalAmount: 700, discount: 90, tax: 18, membershipDiscount: 50 } },
      { _id: b2, company, vehicleId: v2, fromDate: date("2026-11-05T18:30:00Z"), toDate: date("2026-11-08T18:30:00Z"),
        totalDays: 3, status: "completed", isDeleted: false, payment: { totalAmount: 123.45 } },
      { _id: id(), company, vehicleId: missing, fromDate: date("2026-11-05"), toDate: date("2026-11-08"), totalDays: 3, status: "confirmed", isDeleted: false },
      { _id: id(), company, vehicleId: v1, fromDate: date("2026-11-05"), toDate: date("2026-11-08"), totalDays: 3, status: "cancelled", isDeleted: false },
    ]);
    await db.collection("handovers").insertMany([
      { _id: walk, company, bookingId: null, isDeleted: false, handoverStatus: "returned", createdAt: date("2026-10-30"),
        vehicle: { vehicleId: orphan, vehicleName: "Old scooter", vehicleNumber: "OLD" }, customer: { fullName: "Walk in" },
        trip: { pickupDateTime: date("2026-10-30T18:30Z"), dropDateTime: date("2026-11-03T18:30Z"), numberOfDays: 4 }, payment: { totalAmount: 100.05 } },
      { _id: id(), company, bookingId: b1, isDeleted: false, handoverStatus: "returned", createdAt: date("2026-11-10") },
    ]);
    const payment = (pid, at, extra) => ({ _id: pid, company, bookingId: b1, createdAt: date(at), amount: 100.015,
      type: "booking", paymentMethod: "cash", vehicle: { vehicleId: v1, vehicleName: "Parity car", vehicleNumber: "TEST1" },
      booking: { bookingAmount: 1200.55 }, collectionHistory: [], isCollected: false, ...extra });
    await db.collection("paymenthistories").insertMany([
      payment(p1, "2026-11-01T04:00Z", { collectionHistory: [{ amount: "10.01" }, { amount: 20.02 }], isCollected: true }),
      payment(p2, "2026-11-02T04:00Z", { company: null, amount: 0, paymentBreakdown: { cash: 30.03, gpay: 40.04, phonePe: 20.02 }, collectedAmount: 15 }),
      payment(p3, "2026-11-03T04:00Z", { type: "refund", amount: 15.125, isCollected: true }),
      payment(p4, "2026-12-01T04:00Z", { booking: { bookingAmount: 2100.99 }, amount: 5 }),
      payment(id(), "2026-11-30T20:00Z", { amount: 777 }), // outside the local November window
      payment(id(), "2026-11-04T04:00Z", { type: "membership", amount: 85.50, bookingId: null, isCollected: true }),
    ]);
    await db.collection("maintenances").insertMany([
      { _id: id(), vehicle: v1, startDate: date("2026-10-20T18:30Z"), endDate: date("2026-11-04T18:30Z"), status: "Scheduled", isDeleted: false },
      { _id: id(), vehicle: v1, startDate: date("2026-11-02T18:30Z"), endDate: date("2026-11-09T18:30Z"), completedDate: date("2026-11-05T18:30Z"), status: "Completed", isDeleted: false },
    ]);
    const raw = {};
    for (const [path, source, key] of [["/import", "vehicles", "vehicles"], ["/payments/import?view=revenue", "payments", "payments"],
      ["/bookings/import?view=revenue", "bookings", "bookings"], ["/maintenance/timeline", "data", "maintenances"]]) {
      const res = await get("GET", `/dashboard${path}`);
      assert.equal(res.status, 200, res.json.message);
      raw[key] = res.json[source];
      assert.ok(Array.isArray(raw[key]), path);
    }
    const normalized = normalizeData(raw);
    await new Promise(resolve => setTimeout(resolve, 400));
    const json = value => JSON.parse(JSON.stringify(value));
    // Reproduce the browser's exact URL, including its accepted IANA alias.
    const decemberUrl = "/dashboard/revenue/report?from=2026-12-01&to=2026-12-31&groupBy=day&excludeService=false&timeZone=Asia%2FCalcutta&details=none";
    const december = await get("GET", decemberUrl);
    assert.equal(december.status, 200, december.json.message);
    const expectedDecember = json(buildReport(normalized, { from: "2026-12-01", to: "2026-12-31", groupBy: "day", excludeServiceFromTarget: false, withDetails: true }));
    delete expectedDecember.bookings;
    delete expectedDecember.payments;
    assert.equal(december.json.success, true);
    assert.equal(december.json.version, "revenue-report-v1");
    assert.equal(december.json.timeZone, "Asia/Calcutta");
    assert.deepEqual(december.json.report, expectedDecember);
    assert.ok(december.json.report.summary.gross > 0, "persisted receipts must not become zero revenue");
    assert.match(december.headers.get("cache-control"), /private, no-store/);
    const decemberCached = await get("GET", decemberUrl);
    assert.equal(decemberCached.status, 200, decemberCached.json.message);
    assert.equal(decemberCached.headers.get("x-dashboard-cache"), "hit");
    assert.deepEqual(decemberCached.json, december.json);
    assert.equal((await client(ctx.base)("GET", decemberUrl)).status, 401, "a warm report remains protected");
    for (const groupBy of ["day", "month", "year"]) for (const exclude of [false, true]) for (const vehicle of [null, String(v1), String(orphan)]) {
      const params = new URLSearchParams({ from: "2026-11-01", to: "2026-11-30", groupBy, excludeService: String(exclude), timeZone: "Asia/Kolkata" });
      if (vehicle) params.set("vehicleId", vehicle);
      const expected = json(buildReport(normalized, { from: "2026-11-01", to: "2026-11-30", groupBy, vehicleId: vehicle, excludeServiceFromTarget: exclude, withDetails: true }));
      for (const details of ["none", "bookings", "payments"]) {
        params.set("details", details);
        const res = await get("GET", `/dashboard/revenue/report?${params}`);
        assert.equal(res.status, 200, res.json.message);
        const wanted = structuredClone(expected);
        if (details !== "bookings") delete wanted.bookings;
        if (details !== "payments") delete wanted.payments;
        assert.deepEqual(res.json.report, wanted, params.toString());
      }
    }
    const url = "/dashboard/revenue/report?from=2026-11-01&to=2026-11-30&timeZone=Asia%2FKolkata";
    const before = await get("GET", url), cached = await get("GET", url);
    assert.equal(cached.json.generatedAt, before.json.generatedAt);
    await db.collection("paymenthistories").updateOne({ _id: p1 }, { $inc: { amount: 10 } });
    await live.markChanged(["payments"]);
    const changed = await get("GET", url);
    assert.equal(changed.json.report.summary.gross, Math.round((before.json.report.summary.gross + 10) * 100) / 100);
    const employee = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Test Rentals" });
    const foreign = await createUserAndLogin(ctx.base, { role: "ADMIN", businessName: "Other Rentals" });
    const foreignOwner = new ObjectId(foreign.user.id), foreignVehicle = id();
    await db.collection("rolepermissions").insertMany(["Test Rentals", "Other Rentals"].map(businessName =>
      ({ businessName, role: "ADMIN", permissions: { "page.revenue.view": true, "page.dashboard.view": true }, updatedBy: company })));
    await db.collection("vehicles").insertOne({ _id: foreignVehicle, company: foreignOwner, vehicleName: "Foreign", isDeleted: false, payments: [] });
    await db.collection("paymenthistories").insertMany([
      payment(id(), "2026-11-01", { company: foreignOwner, amount: 9000, vehicle: { vehicleId: foreignVehicle } }),
      payment(id(), "2026-11-01", { company: foreignOwner, amount: 8000 }), // foreign receipt must not enter through our vehicle
    ]);
    await live.markChanged(["payments", "vehicles", "permissions", "staff"]);
    const scoped = client(ctx.base, employee.token);
    const scopedReport = await scoped("GET", url);
    assert.equal(scopedReport.status, 200, scopedReport.json.message);
    assert.deepEqual(scopedReport.json.report.summary, changed.json.report.summary);
    assert.equal((await scoped("GET", `${url}&vehicleId=${foreignVehicle}`)).status, 404);
    const { invalidateAuthCache } = await import("../src/realtime/authCache.js");
    await db.collection("rolepermissions").updateOne({ businessName: "Test Rentals", role: "ADMIN" }, { $set: { permissions: { "page.revenue.view": true, "page.dashboard.view": false } } });
    invalidateAuthCache();
    await live.markChanged(["permissions"]);
    assert.equal((await scoped("GET", url)).status, 403, "Revenue cannot bypass the original fleet-data permission");
    await db.collection("rolepermissions").updateOne({ businessName: "Test Rentals", role: "ADMIN" }, { $set: { permissions: { "page.revenue.view": false, "page.dashboard.view": true } } });
    invalidateAuthCache();
    await live.markChanged(["permissions"]);
    assert.equal((await scoped("GET", url)).status, 403, "a warm report cannot bypass revoked RBAC");
    assert.equal((await client(ctx.base)("GET", url)).status, 401);
    for (const invalid of ["&timeZone=Invalid", "&vehicleId=bad", "&details=all", "&excludeService=bogus"])
      assert.equal((await get("GET", `${url}${invalid}`)).status, 400);
    // A protected cache entry must not outlive server-side authorization.
    await db.collection("users").updateOne({ _id: company }, { $set: { accountStatus: "BLOCKED" } });
    invalidateAuthCache();
    const denied = await get("GET", url);
    assert.ok([401, 403].includes(denied.status));
  } finally {
    await live.stopRealtime();
    await ctx.stop();
    if (previousTZ === undefined) delete process.env.TZ; else process.env.TZ = previousTZ;
  }
});
