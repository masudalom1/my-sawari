import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";

test("saved monthly settlement details preserve rates and day snapshots with complete scoped related records", async t => {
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
  const read = client(ctx.base, reader.token), outside = await createUserAndLogin(ctx.base, { role: "FLEET_MANAGER", businessName: "Other Settlement Business" });
  await RolePermission.create({ businessName: "Other Settlement Business", role: "FLEET_MANAGER", permissions: { "page.vehicleOwners.view": true }, updatedBy: actor.user.id });
  const today = currentIndiaDate(), [year, month] = today.split("-").map(Number), currentStart = `${today.slice(0, 7)}-01`;
  const vehicle = number => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Saved Settlement Car", vehicleNumber: number,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5,
    createdAt: new Date("2024-02-15T00:00:00+05:30") });
  const car = await vehicle("AS01SH1001"), otherCar = await vehicle("AS01SH1002");
  const owner = patch => Owner.create({ vehicleId: car._id, ownerName: "Saved Original Owner", ownerContactNumber: "9876543210", rate: 10000.01, carRent: 10010.01,
    createdBy: actor.user.id, updatedBy: actor.user.id, ...patch });
  const historic = await owner({ year: 2024, month: 2, actualAmountPaid: 2000, newExpenseMade: 5, finalizedAt: new Date("2024-03-01T00:00:00+05:30"),
    ownerRentTerms: { version: 1, onboardingDate: "2024-02-15", maintenanceDates: ["2024-02-16", "2024-02-17"], deductibleMaintenanceDates: ["2024-02-16"],
      refreshedAt: new Date("2024-02-29T12:00:00Z"), refreshedBy: actor.user.id, refreshSource: "AUTHORIZED_ACTION" } });
  const legacy = await owner({ year: 2024, month: 3, ownerName: "Other Ownership", rate: 20000.02, carRent: 20000.02 });
  const current = await owner({ year, month, ownerProfileId: historic._id, rate: 50000, carRent: 50000 });
  const other = await owner({ vehicleId: otherCar._id, year: 2024, month: 2 });
  const beforeOnboard = await owner({ year: 2024, month: 1 });
  const future = await owner({ ...ownerRentMonth(ownerRentPeriod(month, year) + 1) });
  const cost = async (record, patch = {}) => {
    const latest = await Owner.findById(record._id);
    const response = await api("POST", `/vehicle-owners/${record._id}/expenses`, { vehicleId: String(latest.vehicleId), ownerVersion: latest.__v, clientRequestId: randomUUID(),
      expenseType: "insurance", expenseDate: today, amount: "1.01", borneBy: "company", paidBy: "company", hasDowntime: false, remarks: "Stored expense context", ...patch });
    assert.equal(response.status, 201, JSON.stringify(response.json)); return response.json.data;
  };
  const recovery = await cost(current, { expenseDate: "2024-02-20", amount: 100, borneBy: "mix", companyShare: 60, ownerShare: 40 });
  const apply = await api("POST", `/vehicle-owners/${current._id}/expenses/${recovery._id}/apply`, { settlementId: String(current._id), version: (await Owner.findById(current._id)).__v });
  assert.equal(apply.status, 200, JSON.stringify(apply.json));
  const pending = await cost(historic, { expenseType: "repair", expenseDate: "2024-01-31", hasDowntime: true, maintenanceStartDate: "2024-02-14", maintenanceEndDate: "2024-02-16", rentDeductible: false });
  await cost(legacy, { expenseDate: "2024-02-21", remarks: "Wrong ownership must not appear" });
  await cost(other, { expenseDate: "2024-02-21", remarks: "Wrong vehicle must not appear" });
  for (let i = 0; i < 22; i++) await cost(current, { remarks: `Current expense ${i}` });
  const job = (start, end, patch = {}) => Maintenance.create({ vehicle: car._id, title: "Related maintenance job", status: "Completed",
    startDate: new Date(`${start}T00:00:00+05:30`), endDate: new Date(`${end}T00:00:00+05:30`), createdBy: actor.user.id, ...patch });
  await job("2024-02-28", "2024-03-02", { ownerRentDeductible: true });
  await job("2024-02-28", "2024-03-02", { vehicle: otherCar._id, title: "Wrong vehicle job" });
  for (let i = 0; i < 22; i++) await job(currentStart, `${today.slice(0, 7)}-02`);
  let paid = await Owner.findById(current._id);
  for (let i = 0; i < 22; i++) {
    const beforePaid = paid.actualAmountPaid; paid.actualAmountPaid += 10;
    appendOwnerPayment(paid, { _id: actor.user.id, fullName: "Snapshot Payment Actor" }, { beforePaid, amountPaise: 1000, kind: "PAYMENT", clientRequestId: randomUUID(),
      requestVersion: paid.__v, confirmOverpayment: false, paymentDate: today, method: "cash", transactionReference: `SAVED-${i}` });
    await paid.save();
  }
  paid.finalizedAt = new Date(); await paid.save();
  const path = (record, extra = "", anchor = historic) => `/vehicle-owners/${anchor._id}/financial-history?view=settlement&vehicleId=${car._id}&settlementId=${record._id}${extra}`;
  const beforeOwners = await Owner.collection.find({}).sort({ _id: 1 }).toArray(), beforeExpenses = await Expense.collection.find({}).sort({ _id: 1 }).toArray();

  await t.test("historical leap-month calculations use the saved rate, onboarding and maintenance dates", async () => {
    const response = await read("GET", path(historic)); assert.equal(response.status, 200, JSON.stringify(response.json));
    const data = response.json.data, row = data.settlement, breakdown = row.rentBreakdown;
    assert.equal(row.rate, 10000.01); assert.equal(row.payable, historic.payable); assert.equal(row.actualAmountPaid, 2000); assert.ok(row.finalizedAt);
    assert.equal(breakdown.totalCalendarDays, 29); assert.equal(breakdown.eligibleRentDays, 15); assert.equal(breakdown.finalPayableRentDays, 14);
    assert.equal(breakdown.dailyOwnerRent, 10000.01 / 29); assert.equal(breakdown.maintenanceDays, 2); assert.equal(breakdown.deductibleMaintenanceDays, 1);
    assert.deepEqual(data.savedDaySnapshot.maintenanceDates, ["2024-02-16", "2024-02-17"]);
    assert.equal(data.maintenance.find(row => row.source === "maintenance").historyDays, 2);
    assert.equal(data.maintenance.find(row => row.source === "maintenance").historyStartDate, "2024-02-28");
    assert.ok(data.expenses.some(row => row._id === recovery._id)); assert.ok(data.expenses.some(row => row._id === pending._id));
    assert.doesNotMatch(JSON.stringify(data), /Wrong ownership|Wrong vehicle|accountNumberEnc|publicId|clientRequestId/);
    assert.equal(data.openingPaidAmount, 2000); assert.equal(data.payments.length, 0);
    const legacyData = (await read("GET", path(legacy))).json.data;
    assert.equal(legacyData.settlement.rate, 20000.02); assert.equal(legacyData.settlement.payable, legacy.payable);
    assert.equal(legacyData.settlement.rentBreakdown.dayBasedRentApplied, false); assert.equal(legacyData.settlement.rentBreakdown.dailyOwnerRent, null);
    assert.equal(legacyData.savedDaySnapshot, null);
  });
  await t.test("explicit adjustment links survive the expense month and every related collection can be paged independently", async () => {
    const first = (await read("GET", path(current))).json.data;
    assert.equal(first.settlement.payable, 49960); assert.equal(first.settlement.actualAmountPaid, 220); assert.equal(first.settlement.balance, 49740);
    assert.equal(first.pagination.expenses.total, 23); assert.equal(first.pagination.payments.total, 22); assert.equal(first.pagination.maintenance.total, 22);
    for (const key of ["expenses", "maintenance", "payments"]) { assert.equal(first[key].length, 20); assert.equal(first.pagination[key].hasMore, true); }
    const second = (await read("GET", path(current, "&expensePage=2&maintenancePage=2&paymentPage=2"))).json.data;
    assert.deepEqual(second.settlement, first.settlement); assert.equal(second.expenses.length, 3); assert.equal(second.maintenance.length, 2); assert.equal(second.payments.length, 2);
    for (const key of ["expenses", "maintenance", "payments"]) {
      assert.equal(second.pagination[key].page, 2); assert.equal(second.pagination[key].hasMore, false);
      assert.equal(new Set([...first[key], ...second[key]].map(row => `${row.source || ""}:${row._id}`)).size, first.pagination[key].total);
    }
    const crossMonth = [...first.expenses, ...second.expenses].find(row => row._id === recovery._id);
    assert.equal(crossMonth.settlementLink, "APPLIED_TO_SETTLEMENT"); assert.equal(crossMonth.expenseDate, "2024-02-20"); assert.equal(crossMonth.adjustment.amountPaise, 4000);
    assert.ok(first.payments.every(entry => entry.settlementId === String(current._id) && entry.vehicleId === String(car._id)));
    assert.doesNotMatch(JSON.stringify(first), /requestId|requestVersion|accountNumberEnc|publicId/);
    const independent = (await read("GET", path(current, "&expensePage=2"))).json.data;
    assert.equal(independent.pagination.payments.page, 1); assert.deepEqual(independent.payments, first.payments);
  });
  await t.test("month details retain authorization and reject cross-vehicle, future and client-supplied pricing context", async () => {
    assert.equal((await client(ctx.base)("GET", path(historic))).status, 401);
    assert.equal((await client(ctx.base, outside.token)("GET", path(historic))).status, 404);
    assert.equal((await read("GET", path(other))).status, 404); assert.equal((await read("GET", path(future))).status, 404); assert.equal((await read("GET", path(beforeOnboard))).status, 404);
    assert.equal((await read("GET", path(historic).replace(`vehicleId=${car._id}`, `vehicleId=${otherCar._id}`))).status, 409);
    for (const extra of ["&month=2", "&year=2024", "&rate=1", "&paymentPage=0", "&expensePage=1.5", "&maintenancePage=100001", "&settlementId=bad"]) assert.equal((await read("GET", path(historic, extra))).status, 400);
    assert.deepEqual(await Owner.collection.find({}).sort({ _id: 1 }).toArray(), beforeOwners);
    assert.deepEqual(await Expense.collection.find({}).sort({ _id: 1 }).toArray(), beforeExpenses);
  });
  await t.test("saved month details remain available when the linked vehicle is removed", async () => {
    await Vehicle.collection.deleteOne({ _id: car._id });
    const response = await read("GET", path(historic)); assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.data.settlement.rate, 10000.01); assert.equal(response.json.data.settlement.payable, historic.payable);
  });
});
