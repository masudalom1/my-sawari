import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";
import { clipOwnerMaintenanceRange, countOwnerMaintenanceDays, ownerMaintenanceRange } from "../src/utils/vehicleOwnerMaintenance.js";

test("history counts unique clipped maintenance dates using the settlement interval conventions", () => {
  const operational = ownerMaintenanceRange({ startDate: new Date("2024-02-28T00:00:00+05:30"), endDate: new Date("2024-03-01T00:00:00+05:30"), ownerRentDeductible: true });
  const expense = ownerMaintenanceRange({ ownerExpense: { hasDowntime: true, maintenanceStartDate: "2024-02-29", maintenanceEndDate: "2024-03-03" } });
  assert.deepEqual(operational, ["2024-02-28", "2024-02-29", true]);
  assert.equal(countOwnerMaintenanceDays([operational, expense, expense], "2024-02-29", "2024-03-02"), 3);
  assert.equal(countOwnerMaintenanceDays([["2024-01-01", "2024-01-31"], ["2024-02-01", "2024-02-29"]], null, "2024-02-29"), 60);
  assert.equal(countOwnerMaintenanceDays([["bad", "2024-03-01"], ["2024-03-05", "2024-03-01"]], "2024-02-01", "2024-03-01"), 0);
  assert.equal(clipOwnerMaintenanceRange(operational, "2024-03-01", "2024-03-01"), null);
  assert.equal(ownerMaintenanceRange({ ownerExpense: { hasDowntime: false } }), null);
});

test("complete vehicle history is scoped, paginated, authoritative and read-only from onboarding through today", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: Maintenance } = await import("../src/models/maintenance.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { ownerRentMonth, ownerRentPeriod } = await import("../src/services/vehicleOwnerRent.service.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token);
  const reader = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER" });
  await RolePermission.create({ businessName: "Test Rentals", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const read = client(ctx.base, reader.token), outsider = await createUserAndLogin(ctx.base, { role: "OPERATIONS", businessName: "Other History Business" });
  await RolePermission.create({ businessName: "Other History Business", role: "OPERATIONS", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const today = currentIndiaDate(), [year, month] = today.split("-").map(Number), baseYear = year - 2, from = `${baseYear}-01-15`;
  const makeVehicle = (number, name) => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: name, vehicleNumber: number,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5,
    createdAt: new Date(`${from}T00:00:00+05:30`) });
  const car = await makeVehicle("AS01VH1001", "Selected History Car"), other = await makeVehicle("AS01VH1002", "Other Vehicle Must Stay Out");
  const fields = extra => ({ vehicleId: car._id, ownerName: "Original History Owner", ownerContactNumber: "9876543210", rate: 1000.01, carRent: 1000.01,
    actualAmountPaid: 100, createdBy: actor.user.id, updatedBy: actor.user.id, ...extra });
  const saved = []; let firstRoot, nextRoot;
  for (let index = 0; index < 21; index++) {
    const record = await Owner.create(fields({ ...ownerRentMonth(ownerRentPeriod(1, baseYear) + index),
      ownerName: index < 10 ? "Original History Owner" : "Later History Owner", ownerProfileId: index < 10 ? firstRoot : nextRoot,
      actualAmountPaid: index === 0 ? 1200 : 100 }));
    if (index === 0) firstRoot = record._id; if (index === 10) nextRoot = record._id;
    saved.push(record);
  }
  const current = await Owner.create(fields({ year, month, ownerName: "Current History Owner", ownerProfileId: nextRoot, rate: 2500.03, carRent: 2500.03, actualAmountPaid: 1000 }));
  await Owner.create(fields({ year: baseYear - 1, month: 12, ownerProfileId: firstRoot, carRent: 777, actualAmountPaid: 777 }));
  await Owner.create(fields({ ...ownerRentMonth(ownerRentPeriod(month, year) + 1), carRent: 999999, actualAmountPaid: 0 }));
  const otherRow = await Owner.create(fields({ vehicleId: other._id, year, month, ownerProfileId: firstRoot, carRent: 999999, actualAmountPaid: 111111 }));
  const recordCost = async (row, overrides) => {
    const latest = await Owner.findById(row._id);
    const response = await api("POST", `/vehicle-owners/${row._id}/expenses`, { vehicleId: String(latest.vehicleId), ownerVersion: latest.__v, clientRequestId: randomUUID(),
      expenseType: "maintenance", expenseDate: from, amount: "100.01", borneBy: "mix", companyShare: 60, ownerShare: "40.01", paidBy: "company",
      hasDowntime: true, maintenanceStartDate: `${baseYear}-01-14`, maintenanceEndDate: `${baseYear}-01-17`, rentDeductible: true, remarks: "History maintenance expense", ...overrides });
    assert.equal(response.status, 201, JSON.stringify(response.json)); return response.json.data;
  };
  const maintenanceCost = await recordCost(saved[0], {});
  await recordCost(saved[0], { expenseType: "repair", expenseDate: `${baseYear}-01-20`, amount: "200.02", borneBy: "owner", companyShare: undefined, ownerShare: undefined, paidBy: "owner",
    maintenanceStartDate: `${baseYear}-01-17`, maintenanceEndDate: `${baseYear}-01-20`, rentDeductible: false });
  await recordCost(current, { expenseType: "insurance", expenseDate: today, amount: "300.03", borneBy: "company", companyShare: undefined, ownerShare: undefined,
    hasDowntime: false, maintenanceStartDate: undefined, maintenanceEndDate: undefined, rentDeductible: false });
  await recordCost(saved[0], { expenseDate: `${baseYear}-01-14`, amount: 700, borneBy: "company", companyShare: undefined, ownerShare: undefined,
    hasDowntime: false, maintenanceStartDate: undefined, maintenanceEndDate: undefined, rentDeductible: false });
  await recordCost(otherRow, { expenseDate: today });
  // This historical row is later relinked; its original cost must stay with B.
  const moved = await Owner.create(fields({ vehicleId: other._id, year: baseYear - 1, month: 11, ownerProfileId: firstRoot }));
  await recordCost(moved, { expenseDate: today, remarks: "Other vehicle anchored cost must not leak" });
  moved.vehicleId = car._id; await moved.save();
  const job = (start, end, patch = {}) => Maintenance.create({ vehicle: car._id, startDate: new Date(`${start}T00:00:00+05:30`), endDate: new Date(`${end}T00:00:00+05:30`),
    title: "History maintenance job", status: "Completed", createdBy: actor.user.id, createdByName: "Maintenance Recorder", costs: { totalCost: 999.99 }, ...patch });
  await job(`${baseYear}-01-16`, `${baseYear}-01-21`, { ownerRentDeductible: true });
  await job(`${baseYear}-01-21`, `${baseYear}-01-24`, { status: "Cancelled", ownerRentDeductible: true });
  await job(`${baseYear}-01-01`, `${baseYear}-02-01`, { isDeleted: true });
  await job(`${baseYear}-01-01`, from);
  const tomorrow = currentIndiaDate(new Date(+new Date(`${today}T00:00:00+05:30`) + 86400000));
  const later = currentIndiaDate(new Date(+new Date(`${today}T00:00:00+05:30`) + 3 * 86400000));
  await job(today, later, { status: "In Progress" }); await job(tomorrow, later, { title: "Future job must stay out" });
  await job(`${baseYear}-01-16`, `${baseYear}-01-21`, { vehicle: other._id, title: "Other vehicle job must stay out" });
  const paid = await api("POST", `/vehicle-owners/${current._id}/payments`, { vehicleId: String(car._id), version: current.__v, clientRequestId: randomUUID(),
    amount: 10, paymentDate: today, method: "cash", remarks: "Recorded history payment" });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  const url = (tab = "monthly-rents", page = 1, row = saved[0]) => `/vehicle-owners/${row._id}/financial-history?view=vehicle&vehicleId=${car._id}&tab=${tab}&page=${page}`;
  const beforeOwners = await Owner.collection.find({}).sort({ _id: 1 }).toArray(), beforeVehicle = await Vehicle.findById(car._id).lean();

  await t.test("whole-period summaries include all saved owners of this vehicle and remain independent of pagination", async () => {
    const response = await read("GET", url()); assert.equal(response.status, 200, JSON.stringify(response.json));
    const data = response.json.data, summary = data.summary;
    assert.deepEqual(data.range.from, from); assert.equal(data.range.to, today); assert.equal(data.vehicleId, String(car._id));
    assert.equal(summary.ownerName, "Current History Owner"); assert.equal(summary.currentMonthlyRent, 2500.03);
    assert.equal(summary.totalHistoricalPayableRent, 23500.24); assert.equal(summary.totalRentPaid, 4210); assert.equal(summary.totalOutstandingRent, 19490.23);
    assert.notEqual(summary.totalOutstandingRent, summary.totalHistoricalPayableRent - summary.totalRentPaid);
    assert.equal(summary.totalMaintenanceExpenses, 100.01); assert.equal(summary.totalMaintenanceDays, 7);
    assert.equal(summary.totalCompanyExpenseShare, 360.03); assert.equal(summary.totalOwnerExpenseShare, 240.03);
    assert.equal(summary.settlementCount, 22); assert.equal(summary.expenseCount, 3); assert.equal(summary.openingPaidAmount, 4200);
    assert.equal(data.records.length, 20); assert.equal(data.pagination.total, 22); assert.equal(data.pagination.hasMore, true);
    const second = (await read("GET", url("monthly-rents", 2))).json.data;
    assert.deepEqual(second.summary, summary); assert.equal(second.records.length, 2); assert.equal(second.pagination.hasMore, false);
    const records = [...data.records, ...second.records]; assert.equal(new Set(records.map(row => row._id)).size, 22);
    assert.ok(records.some(row => row.ownerName === "Original History Owner")); assert.ok(records.some(row => row.ownerName === "Later History Owner"));
    assert.ok(records.every(row => row.vehicleId === String(car._id)));
    assert.doesNotMatch(JSON.stringify(data), /Other Vehicle Must Stay Out|accountNumberEnc|publicId|clientRequestId/);
  });
  await t.test("maintenance includes original jobs and expense downtime, without counting overlaps, cancellations or future days twice", async () => {
    const response = await read("GET", url("maintenance")); assert.equal(response.status, 200, JSON.stringify(response.json));
    const data = response.json.data; assert.equal(data.pagination.total, 5);
    assert.equal(data.records.filter(row => row.source === "maintenance").length, 3); assert.equal(data.records.filter(row => row.source === "expense").length, 2);
    assert.equal(data.records.find(row => row.status === "Cancelled").historyDays, 0);
    assert.equal(data.records.find(row => row.status === "In Progress").historyDays, 1);
    assert.equal(data.summary.totalMaintenanceDays, 7); assert.equal(data.summary.totalMaintenanceExpenses, 100.01);
    assert.doesNotMatch(JSON.stringify(data), /Future job must stay out|Other vehicle job must stay out/);
  });
  await t.test("payments show saved allocation history and expenses never follow a relinked row to another vehicle", async () => {
    const payments = (await read("GET", url("payments"))).json.data;
    assert.equal(payments.records.length, 1); assert.equal(payments.records[0].amount, 10); assert.equal(payments.summary.totalRentPaid, 4210);
    const expenses = (await read("GET", url("expenses", 1, moved))).json.data;
    assert.equal(expenses.records.length, 3); assert.ok(expenses.records.every(row => row.vehicleId === String(car._id)));
    assert.equal(expenses.records.find(row => row._id === maintenanceCost._id).matchesCurrentOwnership, false);
    assert.equal(expenses.records.find(row => row.expenseType === "insurance").matchesCurrentOwnership, true);
    assert.doesNotMatch(JSON.stringify(expenses), /Other vehicle anchored cost must not leak|res\.cloudinary|publicId/);
  });
  await t.test("expense history retains all responsibility and payment fields and counts shared maintenance expenses once", async () => {
    const beforeExpenses = await Expense.collection.find({}).sort({ _id: 1 }).toArray();
    const expenses = (await read("GET", url("expenses"))).json.data, maintenance = (await read("GET", url("maintenance"))).json.data;
    const rows = expenses.records, shared = rows.find(row => row._id === maintenanceCost._id);
    assert.equal(rows.length, 3); assert.equal(new Set(rows.map(row => row._id)).size, 3);
    assert.equal(shared.expenseDate, from); assert.equal(shared.expenseType, "maintenance"); assert.equal(shared.amount, 100.01);
    assert.equal(shared.borneBy, "mix"); assert.equal(shared.paidBy, "company"); assert.equal(shared.companyShare, 60); assert.equal(shared.ownerShare, 40.01);
    assert.equal(shared.companyPaid, 100.01); assert.equal(shared.ownerPaid, 0); assert.equal(shared.recoverableFromOwner, 40.01); assert.equal(shared.reimbursableToOwner, 0);
    assert.equal(shared.ownerId, String(saved[0]._id)); assert.equal(shared.ownerProfileId, String(firstRoot));
    assert.deepEqual(shared.ownerPeriod, { month: 1, year: baseYear });
    assert.equal(shared.ownerName, "Original History Owner"); assert.equal(shared.createdBy, actor.user.id); assert.equal(shared.updatedBy, actor.user.id);
    assert.ok(shared.recordedByName); assert.ok(shared.createdAt); assert.ok(shared.updatedAt); assert.equal(shared.adjustment.status, "PENDING");
    assert.equal(shared.hasDowntime, true); assert.equal(shared.maintenanceDays, 4); assert.equal(shared.settlementHandling, "MANUAL_REVIEW");
    const matching = maintenance.records.filter(row => row.source === "expense" && row._id === shared._id);
    assert.equal(matching.length, 1); assert.equal(matching[0].amount, shared.amount);
    for (const summary of [expenses.summary, maintenance.summary]) {
      assert.equal(summary.expenseCount, 3); assert.equal(summary.totalMaintenanceExpenses, 100.01);
      assert.equal(summary.totalCompanyExpenseShare, 360.03); assert.equal(summary.totalOwnerExpenseShare, 240.03);
      assert.equal(summary.totalHistoricalPayableRent, 23500.24); assert.equal(summary.totalRentPaid, 4210);
    }
    assert.deepEqual(expenses.summary, maintenance.summary);
    const repeated = (await read("GET", url("expenses"))).json.data;
    assert.deepEqual(repeated.records, rows); assert.deepEqual(repeated.summary, expenses.summary);
    assert.deepEqual(await Expense.collection.find({}).sort({ _id: 1 }).toArray(), beforeExpenses);
  });
  await t.test("history retains existing authorization, rejects stale vehicle context and never writes ledger or fleet data", async () => {
    assert.equal((await client(ctx.base)("GET", url())).status, 401);
    assert.equal((await client(ctx.base, outsider.token)("GET", url())).status, 404);
    assert.equal((await read("GET", url().replace(String(car._id), String(other._id)))).status, 409);
    for (const query of ["&month=1", "&year=2024", "&unexpected=true"]) assert.equal((await read("GET", url() + query)).status, 400);
    assert.equal((await read("GET", url("invalid"))).status, 400); assert.equal((await read("GET", url("payments", 0))).status, 400);
    assert.deepEqual(await Owner.collection.find({}).sort({ _id: 1 }).toArray(), beforeOwners);
    assert.deepEqual(await Vehicle.findById(car._id).lean(), beforeVehicle);
  });
  await t.test("soft-deleted vehicles retain onboarding and saved history, while unavailable dates are never invented", async () => {
    await Vehicle.updateOne({ _id: car._id }, { $set: { isDeleted: true } });
    const deleted = await read("GET", url()); assert.equal(deleted.status, 200); assert.equal(deleted.json.data.summary.onboardingDate, from);
    assert.equal(deleted.json.data.currentSettlement.vehicle.isDeleted, true);
    await Vehicle.collection.deleteOne({ _id: car._id });
    const missing = await read("GET", url()); assert.equal(missing.status, 200); assert.equal(missing.json.data.summary.onboardingDate, null);
    assert.equal(missing.json.data.currentSettlement.vehicle, null); assert.equal(missing.json.data.range.from, null);
  });
});
