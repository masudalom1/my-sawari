import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { calculateOwnerRentSettlement as calculate } from "../src/services/vehicleOwnerRentCalculation.service.js";
import { calculateVehicleOwnerAmounts } from "../src/utils/vehicleOwnerCalculations.js";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";

const row = patch => ({ year: 2026, month: 1, rate: 31000, carRent: 31000,
  ownerRentTerms: { version: 1, onboardingDate: "2026-01-16", maintenanceDates: [], deductibleMaintenanceDates: [] }, ...patch });

test("owner rent includes onboarding day and uses the actual month divisor", () => {
  const { breakdown: value, amounts } = calculate(row());
  assert.equal(value.eligibleRentDays, 16); assert.equal(value.nonEligibleDaysBeforeOnboarding, 15);
  assert.equal(value.dailyOwnerRent, 1000); assert.equal(value.basePayableRent, 16000); assert.equal(amounts.payable, 16000);
  for (const [month, year, days] of [[2, 2024, 29], [2, 2026, 28], [4, 2026, 30], [1, 2026, 31]]) {
    const full = calculate(row({ year, month, rate: 10000.01, carRent: 10000.01, ownerRentTerms: { version: 1, onboardingDate: "2020-01-01" } }));
    assert.equal(full.breakdown.totalCalendarDays, days); assert.equal(full.amounts.payable, 10000.01);
  }
  assert.equal(calculate(row({ ownerRentTerms: { version: 1, onboardingDate: "2026-02-01" } })).amounts.payable, 0);
});

test("only explicit maintenance dates reduce rent; overlaps and ineligible dates count once", () => {
  const value = calculate(row({ ownerRentTerms: { version: 1, onboardingDate: "2026-01-16",
    maintenanceDates: ["2026-01-15", "2026-01-16", "2026-01-17", "2026-01-18"],
    deductibleMaintenanceDates: ["2026-01-15", "2026-01-16", "2026-01-16", "2026-01-17", "2026-01-30"] } })).breakdown;
  assert.equal(value.maintenanceDays, 3); assert.equal(value.deductibleMaintenanceDays, 2);
  assert.equal(value.finalPayableRentDays, 14); assert.equal(value.maintenanceDayDeduction, 2000); assert.equal(value.netPayableRent, 14000);
});

test("proration rounds once to paise, retains signed manual adjustments and separates applied recovery", () => {
  const value = calculate(row({ ownerRentTerms: { version: 1, onboardingDate: "2020-01-01", maintenanceDates: ["2026-01-01"], deductibleMaintenanceDates: ["2026-01-01"] },
    carRent: 32000, appliedExpenseDeductions: 400, newExpenseMade: 700, extraPaidLastMonth: 100, expenseReimbursement: 200, actualAmountPaid: 15000 })).breakdown;
  assert.equal(value.basePayableRent, 30000); assert.equal(value.signedManualAdjustments, 600);
  assert.equal(value.netPayableRent, 30400); assert.equal(value.remainingBalance, 15400);
  const pennies = calculate(row({ year: 2024, month: 2, rate: 100.01, carRent: 100.01,
    ownerRentTerms: { version: 1, onboardingDate: "2020-01-01", maintenanceDates: ["2024-02-29"], deductibleMaintenanceDates: ["2024-02-29"] } })).breakdown;
  assert.equal(pennies.basePayableRent, 96.56); assert.equal(pennies.maintenanceDayDeduction, 3.45);
});

test("negative net rent and overpayment follow the authorized formula, with revenue unchanged", () => {
  const input = row({ ownerRentTerms: { version: 1, onboardingDate: "2026-01-31" }, appliedExpenseDeductions: 2000, newExpenseMade: 2000,
    ratePerDay: 999, applicableDays: 15, availableDays: 10 });
  const result = calculate(input), legacy = calculateVehicleOwnerAmounts(input);
  assert.equal(result.amounts.payable, -1000); assert.equal(result.amounts.balance, 0); assert.equal(result.amounts.extraPaymentMade, 1000);
  for (const field of ["maxRevenue", "availableCarRevenue", "ratePerDay", "applicableDays", "availableDays", "expensePlusPaid"]) assert.equal(result.amounts[field], legacy[field]);
  const saved = { ...input, ownerRentTerms: undefined, actualAmountPaid: 500 };
  assert.deepEqual(calculate(saved).amounts, calculateVehicleOwnerAmounts(saved));
});

test("current-month drawer, deductions, generation and reconciliation share authoritative owner rent", async t => {
  const ctx = await startTestApp({ EXPENSE_ENC_KEY: "owner-proration-test-only-key" }); t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: Maintenance } = await import("../src/models/maintenance.model.js");
  const { default: RolePermission } = await import("../src/models/rolePermission.model.js");
  const { currentOwnerRentPeriod, reconcileCurrentOwnerRent, generateMonthlyOwnerRent, saveOwnerRentSchedule, startMonthlyOwnerRent } = await import("../src/services/vehicleOwnerRent.service.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token);
  const staff = await createUserAndLogin(ctx.base, { role: "OPERATIONS" });
  await RolePermission.create({ businessName: "Test Rentals", role: "OPERATIONS", permissions: { "page.vehicleOwners.view": true, "page.expense.create": true }, updatedBy: actor.user.id });
  const period = currentOwnerRentPeriod(), key = period.startDate.slice(0, 7), calendarDays = Number(period.endDate.slice(-2));
  let sequence = 0;
  const vehicle = () => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Prorated Owner Car", vehicleNumber: `AS01PR${String(++sequence).padStart(4, "0")}`,
    manufacturer: "Maruti", category: "car", vehicleType: "Hatchback", fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5,
    pricePerDay: 999, createdAt: new Date(`${key}-16T00:00:00+05:30`) });
  const car = await vehicle();
  const created = await api("POST", "/vehicle-owners", { vehicleId: String(car._id), year: period.year, month: period.month,
    ownerName: "Proration Owner", ownerContactNumber: "9876543210", rate: 31000, carRent: 31000, ratePerDay: 999 });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ownerId = created.json.data._id, ownerPath = `/vehicle-owners/${ownerId}`, expected = days => Math.round(3100000 * days / calendarDays) / 100;
  assert.equal(created.json.data.ownerRentPolicyVersion, 1); assert.equal(created.json.data.payable, expected(calendarDays - 15));
  const oldPeriod = period.month === 1 ? { month: 12, year: period.year - 1 } : { month: period.month - 1, year: period.year };
  const historical = await Owner.create({ vehicleId: car._id, ownerProfileId: ownerId, ...oldPeriod, ownerName: "Proration Owner", ownerContactNumber: "9876543210",
    carRent: 9000, actualAmountPaid: 9000, createdBy: actor.user.id, updatedBy: actor.user.id });
  const historicalBefore = await Owner.findById(historical._id).lean();
  await t.test("historical row selection resolves the real India month without writing either row", async () => {
    const before = await Owner.findById(ownerId).lean(), response = await api("GET", `/vehicle-owners/${historical._id}/financial-history`);
    assert.equal(response.status, 200, JSON.stringify(response.json)); assert.deepEqual(response.json.data.period, { year: period.year, month: period.month });
    assert.equal(response.json.data.currentSettlement._id, ownerId); assert.equal(response.json.data.rentBreakdown.onboardingDate, `${key}-16`);
    assert.equal(response.json.data.rentBreakdown.netPayableRent, before.payable); assert.equal(response.json.data.rentPeriod.timeZone, "Asia/Kolkata");
    assert.deepEqual(await Owner.findById(ownerId).lean(), before); assert.deepEqual(await Owner.findById(historical._id).lean(), historicalBefore);
    for (const search of ["", `&search=${car.vehicleNumber}`]) {
      const listed = await api("GET", `/vehicle-owners?vehicleId=${car._id}&year=${period.year}&month=${period.month}${search}`);
      assert.equal(listed.status, 200); assert.equal(listed.json.data[0].ownerRentPolicyVersion, 1);
    }
    assert.equal((await api("GET", `${ownerPath}/financial-history?month=${oldPeriod.month}`)).status, 400);
    const december = currentOwnerRentPeriod(new Date("2026-12-31T18:29:59.999Z")), january = currentOwnerRentPeriod(new Date("2026-12-31T18:30:00.000Z"));
    assert.equal(december.month, 12); assert.equal(january.month, 1); assert.equal(january.year, 2027);
  });
  const cost = async (from, to, requestId = randomUUID(), who = api) => {
    const savedOwner = await Owner.findById(ownerId);
    const body = { vehicleId: String(car._id), ownerVersion: savedOwner.__v, clientRequestId: requestId, expenseType: "maintenance", expenseDate: currentIndiaDate(),
      amount: "100", borneBy: "company", paidBy: "company", hasDowntime: true, rentDeductible: true,
      maintenanceStartDate: `${key}-${from}`, maintenanceEndDate: `${key}-${to}`, remarks: "Approved owner rent downtime" };
    return { body, response: await who("POST", `${ownerPath}/expenses`, body) };
  };
  await t.test("only authorized explicit day approval changes rent; company costs remain nonrecoverable and retries do not deduct twice", async () => {
    assert.equal((await cost("16", "17", randomUUID(), client(ctx.base, staff.token))).response.status, 403);
    const { body, response } = await cost("16", "17"); assert.equal(response.status, 201, JSON.stringify(response.json));
    const after = await Owner.findById(ownerId).lean(); assert.equal(after.payable, expected(calendarDays - 17)); assert.equal(after.newExpenseMade, 0);
    assert.equal(after.actualAmountPaid, 0); assert.equal(response.json.data.recoverableFromOwner, 0);
    assert.equal(after.maxRevenue, 999 * calendarDays); assert.equal(after.availableCarRevenue, 999 * calendarDays);
    const duplicate = await api("POST", `${ownerPath}/expenses`, body); assert.equal(duplicate.status, 200); assert.equal(duplicate.json.duplicate, true);
    assert.deepEqual(await Owner.findById(ownerId).lean(), after);
    await Maintenance.create({ vehicle: car._id, startDate: new Date(`${key}-19T00:00:00+05:30`), endDate: new Date(`${key}-20T00:00:00+05:30`), status: "Completed", createdBy: actor.user.id });
    assert.equal((await cost("17", "18")).response.status, 201);
    const details = await api("GET", `${ownerPath}/financial-history`);
    assert.equal(details.json.data.rentBreakdown.maintenanceDays, 4); assert.equal(details.json.data.rentBreakdown.deductibleMaintenanceDays, 3);
    assert.equal(details.json.data.rentBreakdown.netPayableRent, expected(calendarDays - 18));
    const summary = await api("GET", `/vehicle-owners/summary?vehicleId=${car._id}&month=${period.month}&year=${period.year}`);
    assert.equal(summary.json.data.totalPayable, details.json.data.rentBreakdown.netPayableRent);
  });
  await t.test("scheduler upgrades unpaid current rows while preserving paid, historical and finalized financial snapshots", async () => {
    const makeOwner = async extra => Owner.create({ vehicleId: (await vehicle())._id, month: period.month, year: period.year, rate: 31000, carRent: 31000,
      ownerName: "Preserved Owner", ownerContactNumber: "9876543210", createdBy: actor.user.id, updatedBy: actor.user.id, ...extra });
    const unpaid = await makeOwner({}), paid = await makeOwner({ actualAmountPaid: 1000 }), finalized = await makeOwner({ finalizedAt: new Date() });
    const paidBefore = await Owner.findById(paid._id).lean(), finalizedBefore = await Owner.findById(finalized._id).lean();
    const pending = await api("GET", `/vehicle-owners/${unpaid._id}`);
    assert.equal(pending.status, 200); assert.equal(pending.json.data.ownerRentUpgradePending, true);
    const result = await reconcileCurrentOwnerRent(); assert.equal(result.failed, 0); assert.equal(result.recalculated, 1);
    const upgraded = await Owner.findById(unpaid._id); assert.equal(upgraded.ownerRentTerms.version, 1); assert.equal(upgraded.payable, expected(calendarDays - 15));
    assert.equal((await api("GET", `/vehicle-owners/${unpaid._id}`)).json.data.ownerRentUpgradePending, false);
    assert.deepEqual(await Owner.findById(paid._id).lean(), paidBefore); assert.deepEqual(await Owner.findById(finalized._id).lean(), finalizedBefore);
    assert.deepEqual(await Owner.findById(historical._id).lean(), historicalBefore);
  });
  await t.test("approved downtime and cost recording roll back together when settlement protection is unavailable", async () => {
    const index = (await Owner.collection.indexes()).find(value => value.unique && value.key.vehicleId && value.key.year && value.key.month);
    const before = await Owner.findById(ownerId).lean(), expenseCount = await Expense.countDocuments({ recordType: "vehicle_owner" });
    await Owner.collection.dropIndex(index.name);
    try {
      assert.equal((await cost("20", "21")).response.status, 503);
      assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner" }), expenseCount);
      assert.deepEqual(await Owner.findById(ownerId).lean(), before);
    } finally { await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); }
  });
  await t.test("automatic generation stores prorated first-month and full following-month owner rent without modifying revenue", async () => {
    const scheduledCar = await vehicle(), source = await Owner.create({ vehicleId: scheduledCar._id, ...oldPeriod, rate: 31000, carRent: 31000,
      ownerName: "Scheduled Owner", ownerContactNumber: "9876543210", createdBy: actor.user.id, updatedBy: actor.user.id });
    await Owner.db.transaction(session => saveOwnerRentSchedule(source, true, actor.user.id, session));
    assert.equal((await generateMonthlyOwnerRent()).failed, 0);
    const first = await Owner.findOne({ vehicleId: scheduledCar._id, year: period.year, month: period.month });
    assert.equal(first.ownerRentTerms.version, 1); assert.equal(first.payable, expected(calendarDays - 15));
    const nextMonth = period.month === 12 ? { year: period.year + 1, month: 1 } : { year: period.year, month: period.month + 1 };
    const nextDate = new Date(`${nextMonth.year}-${String(nextMonth.month).padStart(2, "0")}-01T00:00:00+05:30`);
    assert.equal((await generateMonthlyOwnerRent({ now: nextDate })).failed, 0);
    const full = await Owner.findOne({ vehicleId: scheduledCar._id, ...nextMonth }); assert.equal(full.payable, 31000);
    assert.equal(await Owner.countDocuments({ vehicleId: scheduledCar._id, ...nextMonth }), 1);
    assert.equal(full.maxRevenue, full.ratePerDay * full.applicableDays);
  });
  await t.test("negative net values persist safely and finalized snapshots reject later financial edits", async () => {
    const creditedCar = await vehicle();
    const response = await api("POST", "/vehicle-owners", { vehicleId: String(creditedCar._id), year: period.year, month: period.month,
      ownerName: "Credit Owner", ownerContactNumber: "9876543210", rate: 31000, carRent: 0 });
    assert.equal(response.status, 201, JSON.stringify(response.json)); assert.equal(response.json.data.payable, expected(calendarDays - 15) - 31000);
    const saved = await Owner.findById(response.json.data._id); saved.finalizedAt = new Date(); await saved.save();
    const before = await Owner.findById(saved._id).lean();
    const rejected = await api("PATCH", `/vehicle-owners/${saved._id}`, { version: saved.__v, carRent: 1000 });
    assert.equal(rejected.status, 400); assert.deepEqual(await Owner.findById(saved._id).lean(), before);
    const summary = await api("GET", `/vehicle-owners/summary?vehicleId=${saved.vehicleId}&month=${period.month}&year=${period.year}`);
    assert.equal(summary.status, 200); assert.equal(summary.json.data.totalPayable, before.payable);
    assert.equal(summary.json.data.totalBalance, 0);
  });
  await t.test("the server scheduler generates an owner month without browser requests", async () => {
    const timedCar = await vehicle(), source = await Owner.create({ vehicleId: timedCar._id, ...oldPeriod, rate: 31000, carRent: 31000,
      ownerName: "Background Owner", ownerContactNumber: "9876543210", createdBy: actor.user.id, updatedBy: actor.user.id });
    await Owner.db.transaction(session => saveOwnerRentSchedule(source, true, actor.user.id, session));
    const stop = startMonthlyOwnerRent({ intervalMs: 60000 });
    try {
      let generated;
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline && !generated) {
        generated = await Owner.findOne({ vehicleId: timedCar._id, month: period.month, year: period.year });
        if (!generated) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.ok(generated); assert.equal(generated.payable, expected(calendarDays - 15));
    } finally { await stop(); }
  });
});
