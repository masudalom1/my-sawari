import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRevenueReportEngine } from "../src/services/revenueReportEngine.js";
import { revenueCalendar } from "../src/services/revenueCalendar.js";
import { normalizeData, buildReport } from "../../dashboard-my-sawari/app/features/revenue/engine.js";

const fixture = {
  vehicles: [{ _id: "a", vehicleName: "Car", pricePerDay: 1234.567, createdAt: "2024-02-28T23:30:00Z" },
    { _id: "b", vehicleName: "Activa", pricePerDay: 0, createdAt: "2025-01-01" }],
  payments: Array.from({ length: 60 }, (_, index) => ({ _id: String(index), vehicleId: index % 3 ? "a" : "b",
    createdAt: new Date(Date.UTC(2026, 2, 7, 0, index * 50)).toISOString(), type: index % 7 ? "booking" : "refund",
    amount: index % 4 ? 10.005 + index / 7 : 0, paymentMethod: index % 2 ? "mixed" : "cash",
    paymentBreakdown: index % 4 ? { cash: .005, gpay: .015, phonePe: .025, razorpay: .035 } : { cash: 2, gpay: 3 },
    collectionHistory: index % 5 ? [] : [{ amount: "1.005" }, { amount: 2.005 }], collectedAmount: 3.005,
    collectedPhonePe: 1, isCollected: index % 6 === 0, bookingId: "trip", booking: { bookingAmount: index + .005 } })),
  bookings: [{ _id: "trip", vehicleId: "a", fromDate: "2026-03-07T23:30:00Z", toDate: "2026-03-09T23:30:00Z",
    pickupTime: "2:30 AM", dropTime: "1:30 AM", totalDays: 3.5, payment: { totalAmount: 99.995, discountAmount: 10, membershipDiscount: 4, tax: 5 } },
  { _id: "orphan", vehicleId: "removed", vehicleName: "Removed", fromDate: "2024-02-28", toDate: "2024-03-02", payment: { total: 200.005 } }],
  maintenances: [{ vehicle: "a", startDate: "2026-03-07T23:30:00Z", endDate: "2026-03-09T00:00:00Z", status: "Completed" },
    { vehicle: "a", startDate: "2026-03-08T00:00:00Z", endDate: "2026-03-10T00:00:00Z" },
    { vehicle: "a", startDate: "2026-01-01", endDate: "2026-12-31", status: "Cancelled" }],
};
const json = value => JSON.parse(JSON.stringify(value));

test("server calculation body retains the legacy financial arithmetic and rounding", async () => {
  const source = (await readFile(new URL("../../dashboard-my-sawari/app/features/revenue/engine.js", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const target = (await readFile(new URL("../src/services/revenueReportEngine.js", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  const expected = source.slice(source.indexOf("export function buildReport")).replace("export function", "function").replace("toKey(new Date())", "toKey(now)").trim();
  const actual = target.slice(target.indexOf("function buildReport"), target.lastIndexOf("return { normalizeData, buildReport };")).trim();
  assert.equal(actual, expected);
});

test("server reports exactly match the browser oracle across time zones, DST, grouping and financial edge cases", () => {
  const prior = process.env.TZ;
  try {
    for (const zone of ["UTC", "Asia/Kolkata", "America/New_York", "Australia/Lord_Howe", "Pacific/Apia"]) {
      process.env.TZ = zone;
      const engine = createRevenueReportEngine(zone);
      const legacy = normalizeData(fixture), server = engine.normalizeData(fixture);
      assert.deepEqual(json(server.vehicles), json(legacy.vehicles), zone);
      assert.deepEqual(json(server.bookings), json(legacy.bookings), zone);
      assert.deepEqual(json(server.payments), json(legacy.payments), zone);
      for (const [from, to] of [["2026-03-07", "2026-03-10"], ["2024-02-28", "2024-03-02"], ["2025-01-01", "2026-12-31"]]) {
        for (const groupBy of ["day", "month", "year"]) for (const excludeServiceFromTarget of [true, false]) {
          const options = { from, to, groupBy, excludeServiceFromTarget, withDetails: true };
          assert.deepEqual(json(engine.buildReport(server, options)), json(buildReport(legacy, options)), `${zone} ${from} ${groupBy}`);
          assert.deepEqual(json(engine.buildReport(server, { ...options, vehicleId: "a" })), json(buildReport(legacy, { ...options, vehicleId: "a" })), zone);
        }
      }
      const c = revenueCalendar(zone);
      for (const date of ["2026-03-08", "2026-11-01", "2024-02-29", "2011-12-30"]) {
        const [y, m, d] = date.split("-").map(Number);
        assert.equal(+c.keyToDate(date), +new Date(y, m - 1, d), `${zone} ${date}`);
        assert.equal(+c.combineDateAndTime(`${date}T12:00:00Z`, "2:30 AM"), +(() => { const value = new Date(`${date}T12:00:00Z`); value.setHours(2, 30, 0, 0); return value; })(), zone);
      }
    }
  } finally { if (prior === undefined) delete process.env.TZ; else process.env.TZ = prior; }
});
