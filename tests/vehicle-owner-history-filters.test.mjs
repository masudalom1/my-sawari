import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseOwnerHistoryFilters } from "../src/utils/vehicleOwnerHistoryFilters.js";
import { ownerHistoryExportTotals } from "../src/utils/vehicleOwnerHistoryExport.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

test("history presets use India calendar boundaries, leap years and explicit applicable filters", () => {
  const now = new Date("2024-02-29T18:30:00Z");
  for (const [period, from, to] of [["all", null, "2024-03-01"], ["this-month", "2024-03-01", "2024-03-01"], ["last-month", "2024-02-01", "2024-02-29"],
    ["last-6-months", "2023-10-01", "2024-03-01"], ["this-year", "2024-01-01", "2024-03-01"], ["last-year", "2023-01-01", "2023-12-31"]]) {
    assert.deepEqual(parseOwnerHistoryFilters({ period }, "monthly-rents", now), { period, from, to });
  }
  assert.equal(parseOwnerHistoryFilters({ period: "last-month" }, "payments", new Date("2026-12-31T18:30:00Z")).from, "2026-12-01");
  assert.equal(parseOwnerHistoryFilters({ period: "last-6-months" }, "expenses", new Date("2027-01-01T00:00:00Z")).from, "2026-08-01");
  assert.equal(parseOwnerHistoryFilters({ period: "custom", from: "2024-02-29", to: "2024-03-01" }, "payments", now).from, "2024-02-29");
  for (const [query, tab] of [[{ period: "unknown" }, "expenses"], [{ period: "custom", from: "2023-02-29", to: "2024-03-01" }, "payments"],
    [{ period: "custom", from: "2024-03-01", to: "2024-02-29" }, "payments"], [{ period: "custom", from: "2024-02-01" }, "payments"],
    [{ from: "2024-02-01", to: "2024-03-01" }, "expenses"], [{ method: "cash" }, "expenses"], [{ paymentStatus: "PAID" }, "maintenance"],
    [{ expenseType: "repair" }, "monthly-rents"], [{ borneBy: "other" }, "expenses"], [{ method: "invalid" }, "payments"], [{ paymentStatus: "invalid" }, "payments"]]) assert.throws(() => parseOwnerHistoryFilters(query, tab, now));
});

test("export summaries aggregate exact recorded rows with signed amounts and separate maintenance costs", () => {
  assert.deepEqual(ownerHistoryExportTotals("payments", [{ kind: "PAYMENT", amount: 0.1 }, { kind: "PAYMENT", amount: 0.2 }, { kind: "TOTAL_CORRECTION", amount: -0.01 }]), { records: 3, payments: 0.3, corrections: -0.01 });
  assert.deepEqual(ownerHistoryExportTotals("maintenance", [{ source: "maintenance", jobCost: 200 }, { source: "expense", amount: 100 }]), { records: 2, operationalJobCost: 200, expenseAmount: 100 });
  assert.equal(ownerHistoryExportTotals("monthly-rents", [{ payable: -10, actualAmountPaid: 20, balance: 0, extraPaymentMade: 30 }]).payable, -10);
});

test("filtered history and complete exports retain vehicle scope, saved financial terms and read-only behavior", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: Maintenance } = await import("../src/models/maintenance.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { appendOwnerPayment } = await import("../src/services/vehicleOwnerPayment.service.js");
  const { ownerRentMonth, ownerRentPeriod } = await import("../src/services/vehicleOwnerRent.service.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token);
  const reader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER" });
  await RolePermission.create({ businessName: "Test Rentals", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const read = client(ctx.base, reader.token), outsider = await createUserAndLogin(ctx.base, { businessName: "Unrelated Export Business", role: "OPERATIONS" });
  await RolePermission.create({ businessName: "Unrelated Export Business", role: "OPERATIONS", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const today = currentIndiaDate(), [year, month] = today.split("-").map(Number), onboarding = `${year - 3}-01-15`;
  const vehicle = number => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Export Vehicle", vehicleNumber: number, manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, createdAt: new Date(`${onboarding}T00:00:00+05:30`) });
  const car = await vehicle("AS01EX1001"), other = await vehicle("AS01EX1002");
  const rows = []; let root;
  for (let index = 0; index < 22; index++) {
    const row = await Owner.create({ vehicleId: car._id, ...ownerRentMonth(ownerRentPeriod(month, year) - index), ownerProfileId: root, ownerName: index > 10 ? "Earlier Export Owner" : "Current Export Owner", ownerContactNumber: "9876543210", rate: 1000 + index, carRent: 1000 + index, createdBy: actor.user.id, updatedBy: actor.user.id });
    root ||= row._id; rows.push(row);
  }
  const current = rows[0], old = rows[21];
  appendOwnerPayment(old, { _id: actor.user.id, fullName: "Historical Recorder" }, { beforePaid: 0, amountPaise: 10001, kind: "PAYMENT", clientRequestId: randomUUID(), paymentDate: today, method: "upi", transactionReference: "CURRENT-DATE-OLD-SETTLEMENT", remarks: "Payment belongs to original settlement" }); await old.save();
  const otherOwner = await Owner.create({ vehicleId: other._id, year, month, ownerProfileId: root, ownerName: "Other vehicle", ownerContactNumber: "9876543210", rate: 90000, carRent: 90000, createdBy: actor.user.id, updatedBy: actor.user.id });
  const cost = async (row, patch = {}) => {
    const latest = await Owner.findById(row._id);
    const response = await api("POST", `/vehicle-owners/${row._id}/expenses`, { vehicleId: String(latest.vehicleId), ownerVersion: latest.__v, clientRequestId: randomUUID(), expenseDate: today, expenseType: "repair", amount: 100.01, borneBy: "mix", companyShare: 60, ownerShare: 40.01, paidBy: "company", hasDowntime: false, remarks: "Actual export expense", ...patch });
    assert.equal(response.status, 201, JSON.stringify(response.json)); return response.json.data;
  };
  for (let index = 0; index < 21; index++) await cost(current, index === 0 ? { expenseType: "maintenance", hasDowntime: true, maintenanceStartDate: today, maintenanceEndDate: today } : {});
  await cost(current, { expenseType: "insurance", borneBy: "company", companyShare: undefined, ownerShare: undefined }); await cost(otherOwner);
  await Maintenance.create({ vehicle: car._id, title: "Separate actual job cost", startDate: new Date(`${today}T00:00:00+05:30`), endDate: new Date(+new Date(`${today}T00:00:00+05:30`) + 86400000), status: "Completed", costs: { totalCost: 999 }, createdBy: actor.user.id });
  const query = (tab, filters = {}, exporting = false, page = 1) => `/vehicle-owners/${current._id}/financial-history?${new URLSearchParams({ view: exporting ? "export" : "vehicle", vehicleId: String(car._id), tab, ...(exporting ? {} : { page: String(page) }), ...filters })}`;
  const before = { owners: await Owner.collection.find({}).sort({ _id: 1 }).toArray(), expenses: await Expense.collection.find({}).sort({ _id: 1 }).toArray(), jobs: await Maintenance.collection.find({}).sort({ _id: 1 }).toArray() };

  await t.test("exports include every matching row beyond page one with original rates and actual company branding", async () => {
    for (const tab of ["monthly-rents", "expenses"]) {
      const page = await read("GET", query(tab)), exported = await read("GET", query(tab, {}, true));
      assert.equal(page.status, 200, JSON.stringify(page.json)); assert.equal(exported.status, 200, JSON.stringify(exported.json));
      assert.equal(page.json.data.records.length, 20); assert.equal(exported.json.data.records.length, 22); assert.equal(exported.json.data.pagination.hasMore, false);
      assert.equal(exported.json.data.companyName, "Test Rentals"); assert.equal(exported.json.data.reportTotals.records, 22);
      assert.equal(exported.json.data.vehicleId, String(car._id)); assert.ok(exported.json.data.generatedAt);
      assert.doesNotMatch(JSON.stringify(exported.json), /accountNumber|accountLast4|accountNumberEnc|ifscCode|bankName|upiId|clientRequestId|publicId/);
      if (tab === "monthly-rents") assert.equal(exported.json.data.records.find(row => row._id === String(old._id)).rentBreakdown.monthlyContractualRent, 1021);
    }
  });
  await t.test("payment date filters retain an older original settlement and apply method and recorded status", async () => {
    const filters = { period: "this-month", method: "upi", paymentStatus: "PARTIALLY_PAID" };
    for (const exporting of [false, true]) {
      const response = await read("GET", query("payments", filters, exporting)); assert.equal(response.status, 200, JSON.stringify(response.json));
      const data = response.json.data; assert.equal(data.records.length, 1); assert.equal(data.records[0].settlementId, String(old._id));
      assert.equal(data.records[0].paymentDate, today); assert.equal(data.reportTotals.payments, 100.01);
    }
    assert.equal((await read("GET", query("payments", { period: "this-month", method: "cash" }, true))).json.data.records.length, 0);
  });
  await t.test("expense and maintenance filters match actual records and preserve separate unique totals", async () => {
    const filters = { period: "custom", from: today, to: today, expenseType: "maintenance", borneBy: "mix" };
    for (const tab of ["expenses", "maintenance"]) {
      const response = await read("GET", query(tab, filters, true)); assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.equal(response.json.data.records.length, 1); assert.equal(response.json.data.records[0].expenseType, "maintenance"); assert.equal(response.json.data.reportTotals.expenseAmount, 100.01);
    }
    const jobs = (await read("GET", query("maintenance", { period: "this-month" }, true))).json.data;
    assert.equal(jobs.reportTotals.operationalJobCost, 999); assert.equal(jobs.reportTotals.expenseAmount, 100.01);
    const unpaid = (await read("GET", query("monthly-rents", { period: "this-month", paymentStatus: "UNPAID" }, true))).json.data;
    assert.equal(unpaid.records.length, 1); assert.equal(unpaid.records[0]._id, String(current._id));
  });
  await t.test("filters clamp to onboard/today, reject invalid or private export options, and retain authorization", async () => {
    const future = (await read("GET", query("expenses", { period: "custom", from: `${year + 1}-01-01`, to: `${year + 1}-01-31` }, true))).json.data; assert.equal(future.records.length, 0);
    const all = (await read("GET", query("monthly-rents", { period: "custom", from: `${year - 4}-01-01`, to: `${year + 1}-12-31` }, true))).json.data;
    assert.equal(all.range.from, onboarding); assert.equal(all.range.to, today);
    for (const filters of [{ method: "cash" }, { period: "bad" }, { includeBank: "true" }, { period: "custom", from: today }, { page: "2" }]) assert.equal((await read("GET", query("expenses", filters, true))).status, 400);
    assert.equal((await client(ctx.base)("GET", query("expenses", {}, true))).status, 401);
    assert.equal((await client(ctx.base, outsider.token)("GET", query("expenses", {}, true))).status, 404);
    assert.equal((await read("GET", query("expenses", {}, true).replace(String(car._id), String(other._id)))).status, 409);
    assert.deepEqual(await Owner.collection.find({}).sort({ _id: 1 }).toArray(), before.owners);
    assert.deepEqual(await Expense.collection.find({}).sort({ _id: 1 }).toArray(), before.expenses);
    assert.deepEqual(await Maintenance.collection.find({}).sort({ _id: 1 }).toArray(), before.jobs);
  });
  await t.test("maintenance allocations use the same report timestamp across the India year boundary", async () => {
    const job = await Maintenance.create({ vehicle: car._id, title: "Year boundary snapshot", startDate: new Date(`${year - 1}-11-01T00:00:00+05:30`), endDate: new Date(`${year}-02-01T00:00:00+05:30`), status: "Completed", costs: { totalCost: 10 }, createdBy: actor.user.id });
    const { readVehicleOwnerHistory } = await import("../src/services/vehicleOwnerHistory.service.js");
    const now = new Date(`${year - 1}-12-31T18:29:59Z`), filters = parseOwnerHistoryFilters({ period: "custom", from: `${year - 1}-11-01`, to: `${year - 1}-12-31` }, "maintenance", now);
    const history = await readVehicleOwnerHistory({ owner: current, scope: { records: {} }, tab: "maintenance", filters, now, exporting: true });
    const row = history.records.find(record => record._id === String(job._id)), january = row.allocations.find(value => value.month === 1 && value.year === year);
    assert.ok(january); assert.equal(january.basis, "FUTURE_PERIOD"); assert.equal(january.monthlyContractualRent, null);
    assert.equal(history.range.to, `${year - 1}-12-31`);
  });
  await t.test("oversized exports fail explicitly rather than returning the first 5000 records", async () => {
    const { _id, refNo, clientRequestId, ...fixture } = await Expense.collection.findOne({ recordType: "vehicle_owner", "vehicle.id": car._id });
    await Expense.collection.insertMany(Array.from({ length: 5001 }, (_, index) => ({ ...fixture, refNo: `EXP-EXPORT-LIMIT-${index}`, clientRequestId: randomUUID() })));
    const response = await read("GET", query("expenses", {}, true)); assert.equal(response.status, 413, JSON.stringify(response.json));
    assert.match(response.json.message, /Narrow the reporting period/); assert.equal(response.json.data, undefined);
  });
});
