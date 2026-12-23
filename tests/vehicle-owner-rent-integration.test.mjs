import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { calculateOwnerRentSettlement as calculate } from "../src/services/vehicleOwnerRentCalculation.service.js";
import { currentIndiaDate } from "../src/utils/indiaDateRange.js";
import { startTestApp, client, createUserAndLogin } from "./helpers/harness.mjs";
import { applyVehicleOwnerIndexes } from "../scripts/migrate-vehicle-owner-indexes.mjs";

const input = patch => ({ year: 2024, month: 2, rate: 100.01, carRent: 100.01,
  ownerRentTerms: { version: 1, onboardingDate: "2024-02-01" }, ...patch });

test("last-day onboarding and Gregorian leap years keep exactly one eligible day", () => {
  for (const [year, days, expected] of [[1900, 28, 3.57], [2000, 29, 3.45], [2024, 29, 3.45], [2026, 28, 3.57]]) {
    const last = `${year}-02-${days}`, previous = `${year}-02-${days - 1}`;
    const detail = calculate(input({ year, ownerRentTerms: { version: 1, onboardingDate: last,
      maintenanceDates: [previous, `${year}-03-01`], deductibleMaintenanceDates: [previous, `${year}-03-01`] } })).breakdown;
    assert.equal(detail.totalCalendarDays, days); assert.equal(detail.eligibleRentDays, 1);
    assert.equal(detail.nonEligibleDaysBeforeOnboarding, days - 1); assert.equal(detail.finalPayableRentDays, 1);
    assert.equal(detail.deductibleMaintenanceDays, 0); assert.equal(detail.netPayableRent, expected);
  }
});

test("daily rent stays unrounded and only the final prorated financial amounts round to paise", () => {
  const full = calculate(input({ rate: 10000.01, carRent: 10000.01 })).breakdown;
  assert.equal(full.dailyOwnerRent, 10000.01 / 29); assert.equal(full.basePayableRent, 10000.01);
  assert.notEqual(Math.round(full.dailyOwnerRent * 100) * 29 / 100, full.basePayableRent);
  const partial = calculate(input({ ownerRentTerms: { version: 1, onboardingDate: "2024-02-15",
    maintenanceDates: ["2024-02-14", "2024-02-15", "2024-02-16"],
    deductibleMaintenanceDates: ["2024-02-14", "2024-02-15", "2024-02-16"] },
    carRent: 101.02, appliedExpenseDeductions: 0.03, newExpenseMade: 0.05,
    extraPaidLastMonth: 0.01, expenseReimbursement: 0.02, actualAmountPaid: 20.01 })).breakdown;
  assert.equal(partial.eligibleRentDays, 15); assert.equal(partial.deductibleMaintenanceDays, 2);
  assert.equal(partial.finalPayableRentDays, 13); assert.equal(partial.basePayableRent, 44.83);
  assert.equal(partial.signedManualAdjustments, 0.98); assert.equal(partial.netPayableRent, 45.80);
  assert.equal(partial.remainingBalance, 25.79);
});

test("payment status follows recorded amounts and zero liability alone never marks new-policy rent Paid", () => {
  for (const [actualAmountPaid, status, balance, overpaid] of [[0, "UNPAID", 100.01, 0],
    [50, "PARTIALLY_PAID", 50.01, 0], [100.01, "PAID", 0, 0], [110.02, "OVERPAID", 0, 10.01]]) {
    const source = input({ actualAmountPaid }), before = structuredClone(source), { amounts, breakdown } = calculate(source);
    assert.equal(amounts.paymentStatus, status); assert.equal(breakdown.paymentStatus, status);
    assert.equal(amounts.balance, balance); assert.equal(amounts.extraPaymentMade, overpaid);
    assert.deepEqual(source, before);
  }
  const beforeOnboarding = calculate(input({ ownerRentTerms: { version: 1, onboardingDate: "2024-03-01" } }));
  assert.equal(beforeOnboarding.amounts.payable, 0); assert.equal(beforeOnboarding.amounts.paymentStatus, "UNPAID");
  const credit = calculate(input({ newExpenseMade: 101.01 }));
  assert.equal(credit.amounts.payable, -1); assert.equal(credit.amounts.extraPaymentMade, 1);
  assert.equal(credit.amounts.paymentStatus, "OVERPAID"); // Signed credit formula; no payment is invented.
});

test("rent integration allocates downtime, applies only approved costs, and preserves payments", async t => {
  const ctx = await startTestApp(); t.after(() => ctx.stop());
  const { default: Vehicle } = await import("../src/models/vehicle.model.js");
  const { default: Owner } = await import("../src/models/vehicleOwner.model.js");
  const { default: Expense } = await import("../src/models/Expense.js");
  const { default: Maintenance } = await import("../src/models/maintenance.model.js");
  const { currentOwnerRentPeriod, generateMonthlyOwnerRent, reconcileCurrentOwnerRent, saveOwnerRentSchedule } = await import("../src/services/vehicleOwnerRent.service.js");
  await applyVehicleOwnerIndexes(ctx.mongoose.connection.db); await Expense.createIndexes();
  const actor = await createUserAndLogin(ctx.base), api = client(ctx.base, actor.token), current = currentOwnerRentPeriod();
  let sequence = 0;
  const car = createdAt => Vehicle.create({ company: actor.user.id, createdBy: actor.user.id, vehicleName: "Rent Integration Car",
    vehicleNumber: `AS01RI${String(++sequence).padStart(4, "0")}`, manufacturer: "Maruti", category: "car", vehicleType: "Hatchback",
    fuelType: "Petrol", transmission: "Manual", seatingCapacity: 5, pricePerDay: 999,
    createdAt: new Date(`${createdAt}T00:00:00+05:30`) });
  const owner = async (vehicle, patch = {}) => {
    const response = await api("POST", "/vehicle-owners", { vehicleId: String(vehicle._id), year: current.year, month: current.month,
      ownerName: "Rent Integration Owner", ownerContactNumber: "9876543210", rate: 31000, carRent: 31000, ...patch });
    assert.equal(response.status, 201, JSON.stringify(response.json)); return response.json.data;
  };
  const cost = async (selected, patch = {}) => {
    const saved = await Owner.findById(selected._id), body = { vehicleId: String(saved.vehicleId), ownerVersion: saved.__v,
      clientRequestId: randomUUID(), expenseType: "repair", expenseDate: currentIndiaDate(), amount: 100,
      borneBy: "company", paidBy: "company", hasDowntime: false, remarks: "Verified rent integration expense", ...patch };
    const response = await api("POST", `/vehicle-owners/${selected._id}/expenses`, body);
    assert.equal(response.status, 201, JSON.stringify(response.json)); return { body, expense: response.json.data };
  };

  await t.test("multi-month leap-year downtime is clipped, deduplicated and isolated to its ownership relationship", async () => {
    const vehicle = await car("2024-02-27"), source = await owner(vehicle, { year: 2024, month: 1, rate: 100.01, carRent: 100.01 });
    const period = (start, end, patch = {}) => Maintenance.create({ vehicle: vehicle._id, startDate: new Date(`${start}T00:00:00+05:30`),
      endDate: new Date(`${end}T00:00:00+05:30`), createdBy: actor.user.id, status: "Completed", ...patch });
    await period("2024-01-30", "2024-03-02", { ownerRentDeductible: true });
    await period("2024-03-04", "2024-03-05");
    await period("2024-03-05", "2024-03-06", { ownerRentDeductible: true, status: "Cancelled" });
    await period("2024-03-06", "2024-03-07", { ownerRentDeductible: true, isDeleted: true });
    const { body } = await cost(source, { hasDowntime: true, rentDeductible: true,
      maintenanceStartDate: "2024-02-28", maintenanceEndDate: "2024-03-03" });
    assert.equal((await api("POST", `/vehicle-owners/${source._id}/expenses`, body)).json.duplicate, true);
    const otherOwner = await owner(vehicle, { year: 2023, month: 1, ownerName: "Different Ownership" });
    await cost(otherOwner, { hasDowntime: true, rentDeductible: true, maintenanceStartDate: "2024-03-04", maintenanceEndDate: "2024-03-31" });
    await Owner.db.transaction(async session => saveOwnerRentSchedule(await Owner.findById(source._id).session(session), true, actor.user.id, session));
    const generated = await generateMonthlyOwnerRent({ vehicleId: vehicle._id, now: new Date("2024-03-15T00:00:00+05:30") });
    assert.equal(generated.failed, 0); assert.equal(generated.created, 2);
    const february = await Owner.findOne({ vehicleId: vehicle._id, year: 2024, month: 2 }).lean();
    const march = await Owner.findOne({ vehicleId: vehicle._id, year: 2024, month: 3 }).lean();
    const feb = calculate(february).breakdown, mar = calculate(march).breakdown;
    assert.equal(feb.totalCalendarDays, 29); assert.equal(feb.eligibleRentDays, 3); assert.equal(feb.nonEligibleDaysBeforeOnboarding, 26);
    assert.deepEqual(february.ownerRentTerms.deductibleMaintenanceDates, ["2024-02-27", "2024-02-28", "2024-02-29"]);
    assert.equal(feb.grossPayableRent, 10.35); assert.equal(feb.maintenanceDayDeduction, 10.35);
    assert.equal(feb.finalPayableRentDays, 0); assert.equal(february.payable, 0); assert.equal(february.paymentStatus, "UNPAID");
    assert.equal(mar.eligibleRentDays, 31); assert.equal(mar.maintenanceDays, 4); assert.equal(mar.deductibleMaintenanceDays, 3);
    assert.equal(mar.finalPayableRentDays, 28); assert.equal(march.payable, 90.33); assert.equal(mar.maintenanceDayDeduction, 9.68);
    assert.equal(march.balance, 90.33); assert.equal(march.paymentStatus, "UNPAID");
    assert.equal(march.maxRevenue, undefined); assert.equal(march.availableCarRevenue, undefined); assert.equal(march.ratePerDay, 999);
    assert.equal(february.actualAmountPaid, 0); assert.equal(march.actualAmountPaid, 0);
    assert.equal(String(march.ownerProfileId), source._id); assert.equal(march.ownerName, source.ownerName);
    // Later information must not reprice an already closed month.
    await cost(source, { hasDowntime: true, rentDeductible: true, maintenanceStartDate: "2024-03-01", maintenanceEndDate: "2024-03-10" });
    await generateMonthlyOwnerRent({ vehicleId: vehicle._id, now: new Date("2024-03-31T00:00:00+05:30") });
    await reconcileCurrentOwnerRent({ scope: { vehicleId: vehicle._id } });
    assert.deepEqual(await Owner.findById(february._id).lean(), february);
    assert.deepEqual(await Owner.findById(march._id).lean(), march);
  });

  await t.test("owner-paid and company-only expenses stay exempt while recoveries and reimbursements apply exactly once", async () => {
    const vehicle = await car(current.startDate), selected = await owner(vehicle), before = await Owner.findById(selected._id).lean();
    const scenarios = [
      { patch: {}, recovery: 0, reimbursement: 0 },
      { patch: { borneBy: "owner", paidBy: "owner" }, recovery: 0, reimbursement: 0 },
      { patch: { borneBy: "mix", companyShare: 60, ownerShare: 40, paidBy: "both", companyPaid: 60, ownerPaid: 40 }, recovery: 0, reimbursement: 0 },
      { patch: { borneBy: "owner" }, recovery: 100, reimbursement: 0 },
      { patch: { borneBy: "mix", companyShare: 60, ownerShare: 40 }, recovery: 40, reimbursement: 0 },
      { patch: { paidBy: "owner" }, recovery: 0, reimbursement: 100 },
    ];
    const adjustments = [];
    for (const scenario of scenarios) {
      const { expense } = await cost(selected, scenario.patch);
      assert.equal(expense.recoverableFromOwner, scenario.recovery); assert.equal(expense.reimbursableToOwner, scenario.reimbursement);
      assert.equal(expense.adjustment.status, scenario.recovery || scenario.reimbursement ? "PENDING" : "NOT_REQUIRED");
      assert.deepEqual(await Owner.findById(selected._id).lean(), before);
      if (scenario.recovery || scenario.reimbursement) adjustments.push(expense);
    }
    const pending = (await api("GET", `/vehicle-owners/${selected._id}/financial-history`)).json.data;
    assert.equal(pending.pendingRecovery, 140); assert.equal(pending.pendingReimbursement, 100); assert.equal(pending.rentBreakdown.netPayableRent, 31000);
    for (const [index, expense] of adjustments.entries()) {
      const saved = await Owner.findById(selected._id), path = `/vehicle-owners/${selected._id}/expenses/${expense._id}/apply`;
      const request = { settlementId: selected._id, version: saved.__v }, response = await api("POST", path, request);
      assert.equal(response.status, 200, JSON.stringify(response.json));
      const after = await Owner.findById(selected._id).lean(), expenseFilter = { _id: expense._id, recordType: "vehicle_owner" };
      const audit = await Expense.findOne(expenseFilter).lean();
      assert.equal(after.payable, [30900, 30860, 30960][index]); assert.equal(after.balance, after.payable);
      assert.equal(after.actualAmountPaid, 0); assert.equal(after.paymentStatus, "UNPAID");
      assert.equal(String(audit.ownerExpense.adjustment.appliedBy), actor.user.id); assert.ok(audit.ownerExpense.adjustment.appliedAt);
      const retry = await api("POST", path, request); assert.equal(retry.status, 200); assert.equal(retry.json.duplicate, true);
      assert.deepEqual(await Owner.findById(selected._id).lean(), after); assert.deepEqual(await Expense.findOne(expenseFilter).lean(), audit);
    }
    const history = (await api("GET", `/vehicle-owners/${selected._id}/financial-history`)).json.data;
    assert.equal(history.pendingRecovery, 0); assert.equal(history.pendingReimbursement, 0);
    assert.equal(history.rentBreakdown.netPayableRent, 30960); assert.equal(history.rentBreakdown.recoverableOwnerExpenseAmount, 140);
    assert.equal(history.rentBreakdown.reimbursementAdjustments, 100);
    const summary = await api("GET", `/vehicle-owners/summary?vehicleId=${vehicle._id}&year=${current.year}&month=${current.month}`);
    assert.equal(summary.json.data.totalPayable, 30960); assert.equal(summary.json.data.totalBalance, 30960);
  });

  await t.test("only recorded payments change payment status; completely deductible downtime does not invent a payment", async () => {
    const vehicle = await car(current.startDate), selected = await owner(vehicle, { rate: 100.01, carRent: 100.01 });
    for (const [paid, status, balance, overpaid] of [[50, "PARTIALLY_PAID", 50.01, 0], [100.01, "PAID", 0, 0],
      [110.02, "OVERPAID", 0, 10.01], [0, "UNPAID", 100.01, 0]]) {
      const before = await Owner.findById(selected._id), response = await api("PATCH", `/vehicle-owners/${selected._id}`, { version: before.__v, actualAmountPaid: paid });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      const history = (await api("GET", `/vehicle-owners/${selected._id}/financial-history`)).json.data;
      for (const data of [response.json.data, history.currentSettlement]) {
        assert.equal(data.actualAmountPaid, paid); assert.equal(data.paymentStatus, status); assert.equal(data.balance, balance); assert.equal(data.extraPaymentMade, overpaid);
      }
      assert.equal(history.rentBreakdown.totalPaid, paid); assert.equal(history.rentBreakdown.paymentStatus, status);
    }
    await cost(selected, { hasDowntime: true, rentDeductible: true, maintenanceStartDate: current.startDate, maintenanceEndDate: current.endDate });
    const zero = await Owner.findById(selected._id);
    assert.equal(zero.payable, 0); assert.equal(zero.balance, 0); assert.equal(zero.actualAmountPaid, 0); assert.equal(zero.paymentStatus, "UNPAID");
    // Make this test row due for the existing hourly worker without changing its financial inputs.
    zero.ownerRentTerms.refreshedAt = new Date(0); await zero.save();
    const refreshed = await reconcileCurrentOwnerRent({ scope: { vehicleId: vehicle._id } });
    assert.equal(refreshed.failed, 0); assert.equal(refreshed.recalculated, 1);
    const after = await Owner.findById(selected._id);
    assert.equal(after.payable, 0); assert.equal(after.paymentStatus, "UNPAID"); assert.equal(after.actualAmountPaid, 0);
  });
  await t.test("future generation and repeated reconciliation include new records without duplicate days or pending expense deductions", async st => {
    const vehicle = await car(current.startDate), source = await owner(vehicle);
    const nextMonth = current.month === 12 ? { year: current.year + 1, month: 1 } : { year: current.year, month: current.month + 1 };
    const key = `${nextMonth.year}-${String(nextMonth.month).padStart(2, "0")}`, date = day => `${key}-${String(day).padStart(2, "0")}`;
    const nextNow = new Date(`${date(7)}T12:00:00+05:30`);
    const job = (start, end, deductible) => Maintenance.create({ vehicle: vehicle._id, startDate: new Date(`${date(start)}T00:00:00+05:30`),
      endDate: new Date(`${date(end)}T00:00:00+05:30`), ownerRentDeductible: deductible, status: "Completed", createdBy: actor.user.id });
    const { body, expense } = await cost(source, { borneBy: "owner", hasDowntime: true, rentDeductible: true,
      maintenanceStartDate: date(1), maintenanceEndDate: date(2) });
    assert.equal((await api("POST", `/vehicle-owners/${source._id}/expenses`, body)).json.duplicate, true);
    await job(1, 3, true); await job(2, 4, true); await job(4, 5, false);
    await Owner.db.transaction(async session => saveOwnerRentSchedule(await Owner.findById(source._id).session(session), true, actor.user.id, session));
    const original = await Owner.findById(source._id).lean();
    // Advance the real business clock too: model guards deliberately reject a
    // simulated future refresh while the actual calendar is still this month.
    st.mock.timers.enable({ apis: ["Date"], now: +nextNow });
    const generated = await generateMonthlyOwnerRent({ vehicleId: vehicle._id, now: nextNow });
    assert.equal(generated.failed, 0); assert.equal(generated.created, 1);
    let next = await Owner.findOne({ vehicleId: vehicle._id, ...nextMonth }).lean();
    const first = calculate(next).breakdown;
    assert.deepEqual(next.ownerRentTerms.maintenanceDates, [date(1), date(2), date(3), date(4)]);
    assert.deepEqual(next.ownerRentTerms.deductibleMaintenanceDates, [date(1), date(2), date(3)]);
    assert.equal(first.deductibleMaintenanceDays, 3); assert.equal(first.recoverableOwnerExpenseAmount, 0);
    assert.equal(next.payable, Math.round(31000 * (first.totalCalendarDays - 3) / first.totalCalendarDays * 100) / 100);
    assert.equal(next.newExpenseMade, 0); assert.equal(next.actualAmountPaid, 0);

    // A later maintenance write is read from the same existing collections by
    // the unchanged worker. Overlapping dates replace the snapshot, not totals.
    await job(3, 5, true);
    st.mock.timers.tick(3600000);
    const reconcileAt = new Date();
    const refreshed = await reconcileCurrentOwnerRent({ now: reconcileAt, scope: { vehicleId: vehicle._id } });
    assert.equal(refreshed.failed, 0); assert.equal(refreshed.recalculated, 1);
    next = await Owner.findById(next._id).lean();
    assert.deepEqual(next.ownerRentTerms.deductibleMaintenanceDates, [date(1), date(2), date(3), date(4)]);
    assert.equal(calculate(next).breakdown.deductibleMaintenanceDays, 4);
    assert.equal(next.payable, Math.round(31000 * (first.totalCalendarDays - 4) / first.totalCalendarDays * 100) / 100);
    assert.equal(next.newExpenseMade, 0); assert.equal(next.expenseReimbursement, 0); assert.equal(next.actualAmountPaid, 0);
    assert.equal((await Expense.findOne({ _id: expense._id, recordType: "vehicle_owner" })).ownerExpense.adjustment.status, "PENDING");
    const repeat = await reconcileCurrentOwnerRent({ now: reconcileAt, scope: { vehicleId: vehicle._id } });
    assert.equal(repeat.failed, 0); assert.equal(repeat.recalculated, 0);
    assert.deepEqual(await Owner.findById(next._id).lean(), next);
    st.mock.timers.tick(3600000);
    const later = await reconcileCurrentOwnerRent({ now: new Date(), scope: { vehicleId: vehicle._id } });
    assert.equal(later.failed, 0); assert.equal(later.recalculated, 1);
    const after = await Owner.findById(next._id).lean();
    assert.equal(after.payable, next.payable); assert.equal(after.newExpenseMade, 0);
    assert.deepEqual(after.ownerRentTerms.deductibleMaintenanceDates, next.ownerRentTerms.deductibleMaintenanceDates);
    await generateMonthlyOwnerRent({ vehicleId: vehicle._id, now: nextNow });
    assert.equal(await Owner.countDocuments({ vehicleId: vehicle._id, ...nextMonth }), 1);
    assert.equal(await Expense.countDocuments({ recordType: "vehicle_owner", "vehicle.id": vehicle._id }), 1);
    assert.deepEqual(await Owner.findById(source._id).lean(), original);
  });
  for (const name of ["paymenthistories", "wallets", "wallettransactions"]) {
    assert.equal(await ctx.mongoose.connection.db.collection(name).countDocuments(), 0);
  }
});
